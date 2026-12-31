import { and, desc, eq } from "drizzle-orm";

import { ensureDatabase, getDb, getDbClient } from "@/db";
import { connections, portfolioSnapshots } from "@/db/schema";
import {
  PROVIDER_META,
  isProvider,
  type Provider,
  type ProviderCredentials,
  type ProviderSnapshot,
} from "@/lib/portfolio-types";
import { getApiUser, unauthorized } from "@/lib/server/auth";
import { decryptJson, encryptJson } from "@/lib/server/crypto";
import { cleanProviderError, ProviderError } from "@/lib/server/http";
import { buildPortfolio, connectionSummary } from "@/lib/server/portfolio";
import { isRecord, readJsonObject, requireSameOrigin } from "@/lib/server/request-guard";
import { operationalEvent } from "@/lib/server/operational-events";
import { assertSnapshotSafe } from "@/lib/server/snapshot-guard";
import {
  publicCredentialSummary,
  syncProvider,
} from "@/lib/server/providers";

export const dynamic = "force-dynamic";

function connectionError(error: unknown): string {
  return error instanceof ProviderError
    ? cleanProviderError(error)
    : "연결 정보 또는 동기화 저장 처리에 실패했습니다. 다시 시도해 주세요.";
}

function rejectWalletSecrets(credentials: Record<string, unknown>) {
  const forbidden = ["privateKey", "private_key", "seed", "seedPhrase", "mnemonic"];
  if (forbidden.some((key) => key in credentials)) {
    throw new ProviderError(
      "개인키나 시드 문구는 연결에 사용할 수 없습니다. 공개 주소만 입력해 주세요.",
      400,
    );
  }
}

async function ownedConnections(userId: string, provider?: Provider) {
  const db = getDb();
  return db
    .select()
    .from(connections)
    .where(
      provider
        ? and(eq(connections.userId, userId), eq(connections.provider, provider))
        : eq(connections.userId, userId),
    );
}

type Connection = typeof connections.$inferSelect;

// A compare-and-swap write batch prevents an overlapping refresh, reconnect,
// wallet expansion or disconnect from saving a stale observation. Network calls
// happen outside the batch; all statements use bound parameters.
function nextVersion(previous?: Connection) {
  return new Date(Math.max(Date.now(), (Date.parse(previous?.updatedAt ?? "") || 0) + 1)).toISOString();
}

async function saveSnapshot(
  userId: string, provider: Provider, previous: Connection | undefined,
  snapshot: ProviderSnapshot, flow: number, encryptedCredentials: string, publicSummary: string,
) {
  const id = previous?.id ?? crypto.randomUUID();
  const snapshotId = crypto.randomUUID();
  const updatedAt = nextVersion(previous);
  // Prevent same-millisecond or stale timestamps from changing latest-row order.
  if (previous?.lastSyncedAt && snapshot.syncedAt <= previous.lastSyncedAt) {
    snapshot = {...snapshot, syncedAt: new Date(Date.parse(previous.lastSyncedAt) + 1).toISOString()};
  }
  const createdAt = previous?.createdAt ?? updatedAt;
  const insertArgs = [snapshotId, id, userId, provider, snapshot.accountNetUsd, flow, JSON.stringify(snapshot), snapshot.syncedAt];
  const client = getDbClient();
  const result = previous ? await client.batch([
    {sql: `INSERT INTO portfolio_snapshots
      (id,connection_id,user_id,provider,account_net_usd,external_flow_usd,payload_json,synced_at)
      SELECT ?,?,?,?,?,?,?,? FROM connections
      WHERE id=? AND user_id=? AND provider=? AND updated_at=? AND last_synced_at IS ? AND encrypted_credentials=?`,
      args: [...insertArgs, id, userId, provider, previous.updatedAt, previous.lastSyncedAt, previous.encryptedCredentials]},
    {sql: `UPDATE connections SET encrypted_credentials=?, public_summary=?, status='connected',
      last_synced_at=?, last_error=NULL, updated_at=?
      WHERE id=? AND user_id=? AND EXISTS (SELECT 1 FROM portfolio_snapshots WHERE id=? AND connection_id=? AND user_id=?)`,
      args: [encryptedCredentials, publicSummary, snapshot.syncedAt, updatedAt, id, userId, snapshotId, id, userId]},
  ], "write") : await client.batch([
    {sql: `INSERT INTO connections (id,user_id,provider,label,encrypted_credentials,public_summary,status,last_synced_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'connected',?,?,?) ON CONFLICT(user_id,provider) DO NOTHING`,
      args: [id,userId,provider,PROVIDER_META[provider].name,encryptedCredentials,publicSummary,snapshot.syncedAt,createdAt,updatedAt]},
    {sql: `INSERT INTO portfolio_snapshots
      (id,connection_id,user_id,provider,account_net_usd,external_flow_usd,payload_json,synced_at)
      SELECT ?,?,?,?,?,?,?,? FROM connections WHERE id=? AND user_id=? AND provider=?`,
      args: [...insertArgs,id,userId,provider]},
  ], "write");
  if (result[0].rowsAffected !== 1 || result[1].rowsAffected !== 1) {
    throw new ProviderError("다른 연결 작업이 먼저 완료되었습니다. 최신 상태에서 다시 시도해 주세요.", 409);
  }
  return {
    id, userId, provider, label: PROVIDER_META[provider].name,
    encryptedCredentials, publicSummary, status: "connected",
    lastSyncedAt: snapshot.syncedAt, lastError: null, updatedAt, createdAt,
  };
}

async function latestSnapshot(userId: string, connectionId: string): Promise<ProviderSnapshot | null> {
  const [latest] = await getDb().select({ payloadJson: portfolioSnapshots.payloadJson })
    .from(portfolioSnapshots)
    .where(and(eq(portfolioSnapshots.userId, userId), eq(portfolioSnapshots.connectionId, connectionId)))
    .orderBy(desc(portfolioSnapshots.syncedAt), desc(portfolioSnapshots.id)).limit(1);
  if (!latest) return null;
  try {
    const parsed = JSON.parse(latest.payloadJson) as ProviderSnapshot;
    if (!Array.isArray(parsed.holdings) || !Array.isArray(parsed.positions) || !Array.isArray(parsed.warnings)) return null;
    return parsed;
  } catch { return null; }
}

function hasDerivativeCoverage(snapshot: ProviderSnapshot): boolean {
  if (snapshot.coverage?.derivatives != null) {
    return snapshot.coverage.derivatives;
  }
  return (
    snapshot.positions.length > 0 ||
    snapshot.holdings.some((holding) => holding.category === "collateral")
  );
}

async function coverageExpansionFlowUsd(
  userId: string,
  connectionId: string,
  snapshot: ProviderSnapshot,
): Promise<number> {
  if (!hasDerivativeCoverage(snapshot)) return 0;
  const [latest] = await getDb()
    .select()
    .from(portfolioSnapshots)
    .where(
      and(
        eq(portfolioSnapshots.userId, userId),
        eq(portfolioSnapshots.connectionId, connectionId),
      ),
    )
    .orderBy(desc(portfolioSnapshots.syncedAt), desc(portfolioSnapshots.id))
    .limit(1);
  if (!latest) return snapshot.accountNetUsd;

  try {
    const previous = JSON.parse(latest.payloadJson) as ProviderSnapshot;
    if (hasDerivativeCoverage(previous)) return 0;
    return snapshot.accountNetUsd - latest.accountNetUsd;
  } catch {
    return 0;
  }
}

async function accountCoverageExpansionFlowUsd(
  userId: string,
  connectionId: string,
  nextAccountNetUsd: number,
): Promise<number> {
  const [latest] = await getDb()
    .select({ accountNetUsd: portfolioSnapshots.accountNetUsd })
    .from(portfolioSnapshots)
    .where(
      and(
        eq(portfolioSnapshots.userId, userId),
        eq(portfolioSnapshots.connectionId, connectionId),
      ),
    )
    .orderBy(desc(portfolioSnapshots.syncedAt), desc(portfolioSnapshots.id))
    .limit(1);
  return latest ? nextAccountNetUsd - latest.accountNetUsd : nextAccountNetUsd;
}

function mergeWalletEntries(
  current: ProviderCredentials["walletEntries"],
  additions: ProviderCredentials["walletEntries"],
) {
  const addresses = new Map<string, Set<string>>();
  for (const entry of [...(current ?? []), ...(additions ?? [])]) {
    if (!entry || typeof entry !== "object") continue;
    const raw = typeof entry.address === "string" ? entry.address.trim() : "";
    if (!raw || raw.length > 128 || /\s/.test(raw)) continue;
    const address = /^0x[0-9a-fA-F]{40}$/.test(raw) ? raw.toLowerCase() : raw;
    const chains = addresses.get(address) ?? new Set<string>();
    for (const chain of Array.isArray(entry.chains) ? entry.chains : []) {
      if (/^\d{1,10}$/.test(String(chain).trim())) chains.add(String(chain).trim());
    }
    addresses.set(address, chains);
  }
  return Array.from(addresses, ([address, chains]) => ({
    address,
    chains: Array.from(chains).sort(),
  })).filter(entry => entry.chains.length).sort((a,b) => a.address.localeCompare(b.address));
}

export async function GET(request: Request) {
  const user = await getApiUser(request);
  if (!user) return unauthorized();
  try {
    await ensureDatabase();
    const rows = await ownedConnections(user.id);
    return Response.json(
      { connections: rows.map(connectionSummary) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    operationalEvent("connections_read_failed", 500);
    return Response.json(
      { error: connectionError(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function POST(request: Request) {
  const user = await getApiUser(request);
  if (!user) return unauthorized();
  try {
    requireSameOrigin(request);
    const body = await readJsonObject(request);
    await ensureDatabase();
    const action = typeof body.action === "string" ? body.action : "";
    const provider = body.provider;
    if (provider != null && !isProvider(provider)) {
      throw new ProviderError("지원하지 않는 연결 대상입니다.", 400);
    }
    const db = getDb();

    if (action === "connect") {
      if (!isProvider(provider)) {
        throw new ProviderError("연결 대상을 선택해 주세요.", 400);
      }
      if (!isRecord(body.credentials)) throw new ProviderError("연결 정보를 확인해 주세요.", 400);
      const submitted = body.credentials as ProviderCredentials & Record<string, unknown>;
      rejectWalletSecrets(submitted);
      const credentials: ProviderCredentials = provider === "arcus"
        ? { arcusAddress: submitted.arcusAddress, arcusAccountIndex: submitted.arcusAccountIndex }
        : provider === "entropy"
          ? { entropyAddress: submitted.entropyAddress }
        : provider === "ondo_perps"
          ? { apiKey: submitted.apiKey, secretKey: submitted.secretKey, ondoAddress: submitted.ondoAddress }
          : submitted;

      const [existing] = await ownedConnections(user.id, provider);
      const snapshot = await syncProvider(provider, credentials);
      const encryptedCredentials = await encryptJson(credentials);
      assertSnapshotSafe(snapshot, existing ? await latestSnapshot(user.id, existing.id) : null);
      const flow = existing ? await coverageExpansionFlowUsd(user.id, existing.id, snapshot) : snapshot.accountNetUsd;
      const saved = await saveSnapshot(user.id, provider, existing, snapshot, flow,
        encryptedCredentials, publicCredentialSummary(provider, credentials));
      return Response.json(
        {
          ok: true,
          connection: connectionSummary(saved),
          portfolio: await buildPortfolio(user.id),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (action === "add_wallet_entries") {
      if (provider !== "okx_wallet") {
        throw new ProviderError("OKX Wallet 연결에서만 체인을 추가할 수 있습니다.", 400);
      }
      const additions = Array.isArray(body.walletEntries)
        ? (body.walletEntries as NonNullable<ProviderCredentials["walletEntries"]>)
        : [];
      if (!additions.length) {
        throw new ProviderError("추가할 공개 주소와 체인을 입력해 주세요.", 400);
      }
      const [row] = await ownedConnections(user.id, provider);
      if (!row) {
        throw new ProviderError("먼저 OKX Wallet을 연결해 주세요.", 404);
      }

      const credentials = await decryptJson<ProviderCredentials>(row.encryptedCredentials);
      const current = mergeWalletEntries(credentials.walletEntries, []);
      const merged = mergeWalletEntries(current, additions);
      if (JSON.stringify(current) === JSON.stringify(merged)) {
        return Response.json({ok: true, warnings: ["추가할 새로운 주소/체인이 없습니다."],
          portfolio: await buildPortfolio(user.id)}, {headers: {"Cache-Control": "no-store"}});
      }
      const mergedCredentials: ProviderCredentials = {...credentials, walletEntries: merged};
      const snapshot = await syncProvider(provider, mergedCredentials);
      assertSnapshotSafe(snapshot, await latestSnapshot(user.id, row.id));
      const encryptedCredentials = await encryptJson(mergedCredentials);
      const flow = await accountCoverageExpansionFlowUsd(user.id, row.id, snapshot.accountNetUsd);
      await saveSnapshot(user.id, provider, row, snapshot, flow,
        encryptedCredentials, publicCredentialSummary(provider, mergedCredentials));

      return Response.json(
        {
          ok: true,
          warnings: snapshot.warnings,
          portfolio: await buildPortfolio(user.id),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (action === "sync") {
      const rows = await ownedConnections(
        user.id,
        isProvider(provider) ? provider : undefined,
      );
      const results: Array<{
        provider: string;
        ok: boolean;
        error?: string;
        warnings?: string[];
      }> = [];

      for (const row of rows) {
        const rowProvider = row.provider as Provider;
        const started = Date.now();
        try {
          const credentials = await decryptJson<ProviderCredentials>(
            row.encryptedCredentials,
          );
          const snapshot = await syncProvider(rowProvider, credentials);
          assertSnapshotSafe(snapshot, await latestSnapshot(user.id, row.id));
          const flow = await coverageExpansionFlowUsd(user.id, row.id, snapshot);
          await saveSnapshot(user.id, rowProvider, row, snapshot, flow,
            row.encryptedCredentials, publicCredentialSummary(rowProvider, credentials));
          results.push({
            provider: rowProvider,
            ok: true,
            warnings: snapshot.warnings,
          });
        } catch (error) {
          const message = connectionError(error);
          operationalEvent("provider_sync_failed", error instanceof ProviderError ? error.status : 500, Date.now() - started);
          // Never overwrite a successful newer refresh (or a reconnected account)
          // with a delayed provider error. A failed refresh does not advance the
          // observation version, so an in-flight successful refresh can recover it.
          if (!(error instanceof ProviderError && error.status === 409)) {
            await db.update(connections).set({status: "error", lastError: message})
              .where(and(eq(connections.id, row.id), eq(connections.userId, user.id),
                eq(connections.updatedAt, row.updatedAt), eq(connections.encryptedCredentials, row.encryptedCredentials)));
          }
          results.push({ provider: rowProvider, ok: false, error: message });
        }
      }
      return Response.json(
        { ok: results.every((result) => result.ok), results, portfolio: await buildPortfolio(user.id) },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (action === "disconnect") {
      if (!isProvider(provider)) {
        throw new ProviderError("연결 해제 대상을 선택해 주세요.", 400);
      }
      const rows = await ownedConnections(user.id, provider);
      for (const row of rows) {
        await db.batch([
          db.delete(portfolioSnapshots).where(and(eq(portfolioSnapshots.connectionId, row.id), eq(portfolioSnapshots.userId, user.id))),
          db.delete(connections).where(and(eq(connections.id, row.id), eq(connections.userId, user.id))),
        ]);
      }
      return Response.json(
        { ok: true, portfolio: await buildPortfolio(user.id) },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    throw new ProviderError("알 수 없는 작업입니다.", 400);
  } catch (error) {
    const status = error instanceof ProviderError ? error.status : 500;
    if (status >= 500) operationalEvent("connections_write_failed", status);
    return Response.json(
      { error: connectionError(error) },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  }
}
