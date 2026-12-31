import type { ProviderSnapshot } from "@/lib/portfolio-types";
import { ProviderError } from "@/lib/server/http";

const unsafe = (detail: string) =>
  new ProviderError(`${detail}. 이전 정상 동기화 데이터를 유지합니다.`, 502);

function positionCoverage(snapshot: ProviderSnapshot): boolean {
  if (snapshot.coverage?.positions != null) return snapshot.coverage.positions;
  if (snapshot.coverage?.derivatives === false) return false;
  // Older Binance wallet-only snapshots reported derivatives=true despite
  // having no position data; retain their deliberately limited coverage.
  return !snapshot.warnings.some(warning => /포지션[을은] 불러오지 못했습니다|포지션 조회 권한이 없어|포지션 시장 정보를 조회하지 못했습니다/.test(warning));
}

export function assertSnapshotSafe(next: ProviderSnapshot, previous?: ProviderSnapshot | null) {
  if (!Number.isFinite(next.accountNetUsd) || !Number.isFinite(Date.parse(next.syncedAt))) {
    throw unsafe("계정 평가액 또는 동기화 시각이 올바르지 않습니다");
  }
  for (const holding of next.holdings) {
    if (!holding.symbol || ![holding.amount, holding.priceUsd, holding.valueUsd].every(Number.isFinite)) {
      throw unsafe("잔고 응답에 유효하지 않은 값이 있습니다");
    }
  }
  for (const position of next.positions) {
    if (!position.symbol || !["LONG", "SHORT"].includes(position.side) || position.amount <= 0 ||
        ![position.amount, position.notionalUsd, position.entryPriceUsd, position.markPriceUsd,
          position.unrealizedPnlUsd, position.liquidationPriceUsd, position.leverage].every(Number.isFinite)) {
      throw unsafe("포지션 응답에 유효하지 않은 값이 있습니다");
    }
  }
  if (!previous) return;
  if (previous.provider !== next.provider) throw unsafe("연결 대상이 일치하지 않습니다");
  for (const key of ["spot", "funding", "derivatives"] as const) {
    // Legacy snapshots without flags were treated as complete; do not silently
    // replace their data with a partial response. Explicitly partial connections
    // may continue syncing their existing coverage during a known limitation.
    if (next.coverage?.[key] === false && previous.coverage?.[key] !== false) {
      throw unsafe(`거래소 조회 범위가 축소되었습니다 (${key})`);
    }
  }
  const previousWalletComplete = previous.coverage?.walletBalances ??
    !previous.warnings.some(warning => /체인은 OKX Wallet 잔고 API에서 지원하지 않아 제외/.test(warning));
  if (next.coverage?.walletBalances === false && previousWalletComplete) {
    throw unsafe("지갑 체인 조회 범위가 축소되었습니다");
  }
  if (!positionCoverage(next) && positionCoverage(previous)) {
    throw unsafe("선물 포지션 조회 범위가 축소되었습니다");
  }
  if (next.coverage?.valuation === false) {
    const key = (holding: ProviderSnapshot["holdings"][number]) =>
      JSON.stringify([holding.symbol, holding.account.toLowerCase(), holding.chain ?? ""]);
    const previouslyPriced = new Set(previous.holdings.filter(h => h.priceUsd > 0 && h.amount !== 0).map(key));
    if (next.holdings.some(h => h.amount !== 0 && h.priceUsd <= 0 && previouslyPriced.has(key(h)))) {
      throw unsafe("기존 보유 자산의 시세를 확인하지 못했습니다");
    }
  }
}
