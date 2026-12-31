import { and, eq } from "drizzle-orm";

import { ensureDatabase, getDb } from "@/db";
import { connections, costBasisOverrides } from "@/db/schema";
import { isProvider } from "@/lib/portfolio-types";
import { getApiUser, unauthorized } from "@/lib/server/auth";
import { cleanProviderError, ProviderError } from "@/lib/server/http";
import { readJsonObject, requireSameOrigin } from "@/lib/server/request-guard";
import { operationalEvent } from "@/lib/server/operational-events";
import { buildPortfolio, getKrwUsdQuote } from "@/lib/server/portfolio";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const user = await getApiUser(request);
  if (!user) return unauthorized();
  try {
    requireSameOrigin(request);
    const body = await readJsonObject(request, 8192);
    await ensureDatabase();
    if (!isProvider(body.provider)) {
      throw new ProviderError("연결 대상을 확인해 주세요.", 400);
    }
    const symbol = typeof body.symbol === "string" ? body.symbol.trim().toUpperCase() : "";
    const averageEntryKrw = Number(body.averageEntryKrw);
    if (!symbol || symbol.length > 64 || (typeof body.averageEntryKrw !== "number" && typeof body.averageEntryKrw !== "string") || !Number.isFinite(averageEntryKrw) || averageEntryKrw <= 0) {
      throw new ProviderError("평균단가를 0보다 큰 숫자로 입력해 주세요.", 400);
    }

    const db = getDb();
    const [owned] = await db
      .select({ id: connections.id })
      .from(connections)
      .where(
        and(
          eq(connections.userId, user.id),
          eq(connections.provider, body.provider),
        ),
      )
      .limit(1);
    if (!owned) throw new ProviderError("먼저 해당 계정을 연결해 주세요.", 404);

    const quote = await getKrwUsdQuote();
    if (quote.fallback) throw new ProviderError("실시간 환율을 확인하지 못했습니다. 평균단가를 저장하지 않았습니다.", 503);
    const fxKrw = quote.rate;
    const now = new Date().toISOString();
    await db
      .insert(costBasisOverrides)
      .values({
        userId: user.id,
        provider: body.provider,
        symbol,
        averageEntryUsd: averageEntryKrw / fxKrw,
        note: "Manual override",
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          costBasisOverrides.userId,
          costBasisOverrides.provider,
          costBasisOverrides.symbol,
        ],
        set: {
          averageEntryUsd: averageEntryKrw / fxKrw,
          note: "Manual override",
          updatedAt: now,
        },
      });
    return Response.json(
      { ok: true, portfolio: await buildPortfolio(user.id) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status = error instanceof ProviderError ? error.status : 500;
    if (status >= 500) operationalEvent("cost_basis_write_failed", status);
    return Response.json(
      { error: error instanceof ProviderError ? cleanProviderError(error) : "평균단가 저장 처리에 실패했습니다. 잠시 후 다시 시도해 주세요." },
      {
        status,
        headers: { "Cache-Control": "no-store" },
      },
    );
  }
}

export async function DELETE(request: Request) {
  const user = await getApiUser(request);
  if (!user) return unauthorized();
  try {
    requireSameOrigin(request);
    const body = await readJsonObject(request, 8192);
    await ensureDatabase();
    if (!isProvider(body.provider)) {
      throw new ProviderError("연결 대상을 확인해 주세요.", 400);
    }
    const symbol = typeof body.symbol === "string" ? body.symbol.trim().toUpperCase() : "";
    if (!symbol || symbol.length > 64) throw new ProviderError("자산 심볼을 확인해 주세요.", 400);
    const db = getDb();
    await db
      .delete(costBasisOverrides)
      .where(
        and(
          eq(costBasisOverrides.userId, user.id),
          eq(costBasisOverrides.provider, body.provider),
          eq(costBasisOverrides.symbol, symbol),
        ),
      );
    return Response.json(
      { ok: true, portfolio: await buildPortfolio(user.id) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status = error instanceof ProviderError ? error.status : 500;
    if (status >= 500) operationalEvent("cost_basis_write_failed", status);
    return Response.json(
      { error: error instanceof ProviderError ? cleanProviderError(error) : "평균단가 저장 처리에 실패했습니다. 잠시 후 다시 시도해 주세요." },
      {
        status,
        headers: { "Cache-Control": "no-store" },
      },
    );
  }
}

