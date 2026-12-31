import { buildPortfolio } from "@/lib/server/portfolio";
import { ensureDatabase } from "@/db";
import { getApiUser, unauthorized } from "@/lib/server/auth";

import { operationalEvent } from "@/lib/server/operational-events";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const user = await getApiUser(request);
  if (!user) return unauthorized();
  const started = Date.now();
  try {
    await ensureDatabase();
    const portfolio = await buildPortfolio(user.id);
    const elapsed = Date.now() - started;
    if (elapsed > 5000) operationalEvent("portfolio_read_slow", 200, elapsed);
    return Response.json(portfolio, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    operationalEvent("portfolio_read_failed", 500, Date.now() - started);
    return Response.json(
      {
        error: "포트폴리오를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.",
      },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

