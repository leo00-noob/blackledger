import { and, asc, desc, eq, sql } from "drizzle-orm";

import { getDb } from "@/db";
import {
  connections,
  costBasisOverrides,
  portfolioSnapshots,
} from "@/db/schema";
import {
  PROVIDER_META,
  PROVIDERS,
  type ConnectionSummary,
  type NormalizedHolding,
  type NormalizedPosition,
  type Provider,
  type ProviderSnapshot,
} from "@/lib/portfolio-types";
import { fetchJson, numberValue } from "@/lib/server/http";
import { operationalEvent } from "@/lib/server/operational-events";
import { buildPortfolioHistory, HISTORY_LIMIT } from "@/lib/server/portfolio-history";

const FALLBACK_KRW_USD = 1382;
const STABLES = new Set(["USDT", "USDC", "FDUSD", "BUSD", "DAI", "TUSD", "USDE", "USDS", "USDG", "KRW"]);

const ASSET_NAMES: Record<string, string> = {
  BTC: "Bitcoin",
  ETH: "Ethereum",
  SOL: "Solana",
  XRP: "XRP",
  BNB: "BNB",
  DOGE: "Dogecoin",
  ADA: "Cardano",
  AVAX: "Avalanche",
  LINK: "Chainlink",
  TRX: "TRON",
  DOT: "Polkadot",
  USDT: "Tether",
  USDC: "USD Coin",
  KRW: "Korean Won",
  ZEC: "Zcash",
  HYPE: "Hyperliquid",
  AKE: "Akedo",
  USDG: "Global Dollar",
  OAI: "OpenAI Private Market",
  OPAIPON: "OpenAI Private Market Note",
};

type AssetAccumulator = {
  symbol: string;
  name: string;
  totalValueUsd: number;
  spotValueUsd: number;
  futuresExposureUsd: number;
  unrealizedPnlUsd: number;
  priceNumerator: number;
  priceWeight: number;
  changeNumerator: number;
  changeWeight: number;
  venues: Set<string>;
  holdings: Array<
    NormalizedHolding & {
      provider: Provider;
      unrealizedPnlUsd: number;
      costBasisSource: "exchange" | "reconstructed" | "manual" | "unavailable";
    }
  >;
};

export function connectionSummary(row: typeof connections.$inferSelect): ConnectionSummary {
  const provider = row.provider as Provider;
  const meta = PROVIDER_META[provider];
  return {
    id: row.id,
    provider,
    name: meta?.name ?? row.label,
    type: meta?.type ?? "Exchange",
    detail: meta?.detail ?? "Read only",
    publicSummary: row.publicSummary,
    status: row.status,
    lastSyncedAt: row.lastSyncedAt,
    lastError: row.lastError,
  };
}

function safeSnapshot(value: string): ProviderSnapshot | null {
  try {
    const parsed = JSON.parse(value) as ProviderSnapshot;
    return parsed && Array.isArray(parsed.holdings) && Array.isArray(parsed.positions) && Array.isArray(parsed.warnings)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export async function getKrwUsdQuote(): Promise<{rate: number; fallback: boolean}> {
  const endpoints = [
    "https://api.upbit.com/v1/ticker?markets=KRW-USDT",
    "https://api.bithumb.com/v1/ticker?markets=KRW-USDT",
  ];
  for (const endpoint of endpoints) {
    try {
      const response = await fetchJson<Array<Record<string, unknown>>>(endpoint);
      const rate = numberValue(response[0]?.trade_price);
      if (rate > 500 && rate < 5000) return {rate, fallback: false};
    } catch {
      // Try the next domestic venue, then use the conservative fallback.
    }
  }
  operationalEvent("fx_fallback", 503);
  return {rate: FALLBACK_KRW_USD, fallback: true};
}

function signedExposure(position: NormalizedPosition): number {
  return position.side === "SHORT" ? -Math.abs(position.notionalUsd) : Math.abs(position.notionalUsd);
}

export async function buildPortfolio(userId: string) {
  const db = getDb();
  // The indexed latest-per-connection lookup is independent of the history cap.
  // Select payload JSON only for the latest observation of each active account.
  const latestQuery = db.select({ snapshot: portfolioSnapshots }).from(connections)
    .innerJoin(portfolioSnapshots, sql`${portfolioSnapshots.id} = (
      SELECT p.id FROM portfolio_snapshots p
      WHERE p.connection_id = ${connections.id} AND p.user_id = ${connections.userId}
      ORDER BY p.synced_at DESC, p.id DESC LIMIT 1
    )`)
    .where(eq(connections.userId, userId));
  const historyQuery = db.select({
    id: portfolioSnapshots.id, connectionId: portfolioSnapshots.connectionId,
    syncedAt: portfolioSnapshots.syncedAt, accountNetUsd: portfolioSnapshots.accountNetUsd,
    externalFlowUsd: portfolioSnapshots.externalFlowUsd,
  }).from(portfolioSnapshots)
    .innerJoin(connections, and(eq(connections.id, portfolioSnapshots.connectionId),
      eq(connections.userId, portfolioSnapshots.userId)))
    .where(eq(portfolioSnapshots.userId, userId))
    .orderBy(desc(portfolioSnapshots.syncedAt), desc(portfolioSnapshots.id))
    .limit(HISTORY_LIMIT + 1);
  // If a cap boundary exists, seed with the latest observation at or before
  // the excluded timestamp. Keep the read in the same batch as current/history.
  const seedQuery = db.select({
    id: portfolioSnapshots.id, connectionId: portfolioSnapshots.connectionId,
    syncedAt: portfolioSnapshots.syncedAt, accountNetUsd: portfolioSnapshots.accountNetUsd,
    externalFlowUsd: portfolioSnapshots.externalFlowUsd,
  }).from(connections).innerJoin(portfolioSnapshots, sql`${portfolioSnapshots.id} = (
    SELECT p.id FROM portfolio_snapshots p
    WHERE p.connection_id = ${connections.id} AND p.user_id = ${connections.userId}
      AND p.synced_at <= (
        SELECT h.synced_at FROM portfolio_snapshots h JOIN connections c
          ON c.id = h.connection_id AND c.user_id = h.user_id
        WHERE h.user_id = ${userId}
        ORDER BY h.synced_at DESC, h.id DESC LIMIT 1 OFFSET ${HISTORY_LIMIT}
      )
    ORDER BY p.synced_at DESC, p.id DESC LIMIT 1
  )`).where(eq(connections.userId, userId));
  const [[connectionRows, latest, historyRows, overrides, seeds], fxQuote] = await Promise.all([
    db.batch([
      db.select().from(connections).where(eq(connections.userId, userId)).orderBy(asc(connections.createdAt)),
      latestQuery, historyQuery,
      db.select().from(costBasisOverrides).where(eq(costBasisOverrides.userId, userId)),
      seedQuery,
    ]),
    getKrwUsdQuote(),
  ]);
  const fxKrw = fxQuote.rate;
  const latestRows = new Map(latest.map(({snapshot}) => [snapshot.connectionId, snapshot]));
  const truncated = historyRows.length > HISTORY_LIMIT;
  const boundary = truncated ? historyRows[HISTORY_LIMIT].syncedAt : null;
  // Never split a simultaneous valuation event across the cap.
  const chronological = historyRows.slice(0, HISTORY_LIMIT)
    .filter(row => row.syncedAt !== boundary).reverse();
  const historyResult = buildPortfolioHistory(chronological, seeds, truncated, fxKrw);

  const overrideMap = new Map(
    overrides.map((override) => [
      `${override.provider}:${override.symbol.toUpperCase()}`,
      override.averageEntryUsd,
    ]),
  );
  const assets = new Map<string, AssetAccumulator>();
  const allPositions: Array<NormalizedPosition & { provider: Provider }> = [];
  const warnings: string[] = [];
  if (fxQuote.fallback) warnings.push("실시간 환율을 확인하지 못했습니다. 원화 평가액은 임시 환율 기준입니다.");
  if (truncated) warnings.push("이력 조회 한도에 도달했습니다. 전체 기간 수익률은 표시하지 않습니다.");

  function asset(symbolValue: string): AssetAccumulator {
    const symbol = symbolValue.toUpperCase();
    const existing = assets.get(symbol);
    if (existing) return existing;
    const created: AssetAccumulator = {
      symbol,
      name: ASSET_NAMES[symbol] ?? symbol,
      totalValueUsd: 0,
      spotValueUsd: 0,
      futuresExposureUsd: 0,
      unrealizedPnlUsd: 0,
      priceNumerator: 0,
      priceWeight: 0,
      changeNumerator: 0,
      changeWeight: 0,
      venues: new Set(),
      holdings: [],
    };
    assets.set(symbol, created);
    return created;
  }

  for (const connection of connectionRows) {
    if (connection.status === "error") {
      warnings.push(`${connection.label}: 최신 조회 실패 — 마지막 정상 데이터를 표시합니다 (${connection.lastSyncedAt ?? "정상 기록 없음"}).`);
    }
    const row = latestRows.get(connection.id);
    if (!row) continue;
    const snapshot = safeSnapshot(row.payloadJson);
    if (!snapshot) continue;
    const provider = connection.provider as Provider;
    warnings.push(...snapshot.warnings.map((warning) => `${PROVIDER_META[provider].name}: ${warning}`));

    for (const sourceHolding of snapshot.holdings) {
      const target = asset(sourceHolding.symbol);
      const override = overrideMap.get(`${provider}:${target.symbol}`);
      const averageEntryUsd = override ?? sourceHolding.averageEntryUsd ?? null;
      const costBasisSource = override
        ? "manual"
        : sourceHolding.averageEntryUsd
          ? provider === "binance"
            ? "reconstructed"
            : "exchange"
          : "unavailable";
      const unrealizedPnlUsd =
        averageEntryUsd && sourceHolding.category !== "collateral" && sourceHolding.priceUsd > 0
          ? (sourceHolding.priceUsd - averageEntryUsd) * sourceHolding.amount
          : 0;
      target.totalValueUsd += sourceHolding.valueUsd;
      if (sourceHolding.category === "spot" || sourceHolding.category === "wallet") {
        target.spotValueUsd += sourceHolding.valueUsd;
      }
      target.unrealizedPnlUsd += unrealizedPnlUsd;
      if (sourceHolding.priceUsd > 0) {
        target.priceNumerator += sourceHolding.priceUsd * Math.abs(sourceHolding.amount);
        target.priceWeight += Math.abs(sourceHolding.amount);
      }
      if (sourceHolding.change24Pct != null) {
        target.changeNumerator += sourceHolding.change24Pct * Math.abs(sourceHolding.valueUsd);
        target.changeWeight += Math.abs(sourceHolding.valueUsd);
      }
      target.venues.add(sourceHolding.venue);
      target.holdings.push({
        ...sourceHolding,
        provider,
        averageEntryUsd,
        unrealizedPnlUsd,
        costBasisSource,
      });
    }

    for (const position of snapshot.positions) {
      const target = asset(position.symbol);
      target.futuresExposureUsd += signedExposure(position);
      target.unrealizedPnlUsd += position.unrealizedPnlUsd;
      target.venues.add(position.venue);
      if (!target.priceWeight && position.markPriceUsd) {
        target.priceNumerator += position.markPriceUsd * Math.abs(position.notionalUsd);
        target.priceWeight += Math.abs(position.notionalUsd);
      }
      allPositions.push({ ...position, provider });
    }
  }

  const totalNetWorthUsd = Array.from(latestRows.values()).reduce(
    (sum, row) => sum + row.accountNetUsd,
    0,
  );
  const liveAssets = Array.from(assets.values())
    .map((item) => ({
      symbol: item.symbol,
      name: item.name,
      totalValueKrw: item.totalValueUsd * fxKrw,
      spotValueKrw: item.spotValueUsd * fxKrw,
      futuresExposureKrw: item.futuresExposureUsd * fxKrw,
      currentPriceKrw:
        item.priceWeight > 0 ? (item.priceNumerator / item.priceWeight) * fxKrw : 0,
      unrealizedPnlKrw: item.unrealizedPnlUsd * fxKrw,
      change24Pct:
        item.changeWeight > 0 ? item.changeNumerator / item.changeWeight : 0,
      venues: Array.from(item.venues),
      holdings: item.holdings.map((holding) => ({
        provider: holding.provider,
        venue: holding.venue,
        account: holding.account,
        chain: holding.chain ?? null,
        amount: holding.amount,
        symbol: holding.symbol,
        valueKrw: holding.valueUsd * fxKrw,
        priceKrw: holding.priceUsd * fxKrw,
        averageEntryKrw:
          holding.averageEntryUsd != null ? holding.averageEntryUsd * fxKrw : null,
        unrealizedPnlKrw: holding.unrealizedPnlUsd * fxKrw,
        exposure:
          holding.category === "collateral"
            ? "Collateral"
            : holding.category === "cash"
              ? "Cash"
              : "Long",
        costBasisSource: holding.costBasisSource,
      })),
    }))
    .sort((a, b) => b.totalValueKrw - a.totalValueKrw);

  const positions = allPositions
    .map((position) => ({
      provider: position.provider,
      symbol: position.contractSymbol ?? `${position.symbol}USDT`,
      assetSymbol: position.symbol,
      side: position.side,
      venue: position.venue,
      amount: position.amount,
      sizeKrw: position.notionalUsd * fxKrw,
      entryKrw: position.entryPriceUsd * fxKrw,
      markKrw: position.markPriceUsd * fxKrw,
      unrealizedPnlKrw: position.unrealizedPnlUsd * fxKrw,
      liquidationKrw: position.liquidationPriceUsd * fxKrw,
      leverage: position.leverage,
      marginMode: position.marginMode,
    }))
    .sort((a, b) => b.sizeKrw - a.sizeKrw);

  const accounts = connectionRows.map((connection) => {
    const latest = latestRows.get(connection.id);
    const snapshot = latest ? safeSnapshot(latest.payloadJson) : null;
    return {
      ...connectionSummary(connection),
      valueKrw: (latest?.accountNetUsd ?? 0) * fxKrw,
      coverage: snapshot?.coverage,
    };
  });

  const allocation = accounts.map((account) => ({
    provider: account.provider,
    label: account.name,
    valueKrw: account.valueKrw,
  }));
  let spotKrw = 0;
  let stableKrw = 0;
  let derivativeEquityKrw = 0;
  for (const asset of liveAssets) {
    for (const holding of asset.holdings) {
      if (holding.exposure === "Collateral") {
        derivativeEquityKrw += holding.valueKrw;
      } else if (STABLES.has(asset.symbol)) {
        stableKrw += holding.valueKrw;
      } else {
        spotKrw += holding.valueKrw;
      }
    }
  }

  return {
    mode: connectionRows.length && latestRows.size ? "live" : "empty",
    fxKrw,
    asOf: accounts
      .map((account) => account.lastSyncedAt)
      .filter(Boolean)
      .sort()
      .at(-1) ?? null,
    totalNetWorthKrw: totalNetWorthUsd * fxKrw,
    assets: liveAssets,
    positions,
    accounts,
    allocation,
    composition: { spotKrw, derivativeEquityKrw, stableKrw },
    ...historyResult,
    warnings,
    availableProviders: PROVIDERS,
  };
}
