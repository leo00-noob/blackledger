import {
  PROVIDER_META,
  type NormalizedHolding,
  type NormalizedPosition,
  type Provider,
  type ProviderCredentials,
  type ProviderSnapshot,
} from "@/lib/portfolio-types";
import {
  BINANCE_MARKET_DATA_BASE,
  binanceFuturesRelay,
  binanceRequestHeaders,
  isBinanceHostError,
  withBinanceFuturesFailover,
  withBinanceSpotFailover,
} from "@/lib/server/binance-endpoints";
import { binanceFuturesWsRequests } from "@/lib/server/binance-ws";
import { syncOndoPerps } from "@/lib/server/ondo-perps";
import { syncEntropy } from "@/lib/server/entropy";
import { hmac, jwtHs256 } from "@/lib/server/crypto";
import {
  cleanProviderError,
  fetchJson,
  finiteNumber,
  requiredArray,
  requiredNumber,
  numberValue,
  positive,
  ProviderError,
} from "@/lib/server/http";

const STABLES = new Set([
  "USDT",
  "USDC",
  "FDUSD",
  "BUSD",
  "DAI",
  "TUSD",
  "USDE",
  "USDS",
]);

const CHAIN_NAMES: Record<string, string> = {
  "0": "Bitcoin",
  "1": "Ethereum",
  "10": "Optimism",
  "25": "Cronos",
  "56": "BNB Chain",
  "137": "Polygon",
  "143": "Monad",
  "195": "Tron",
  "196": "X Layer",
  "250": "Fantom",
  "324": "zkSync Era",
  "501": "Solana",
  "784": "Sui",
  "999": "HyperEVM",
  "8453": "Base",
  "42161": "Arbitrum",
  "43114": "Avalanche",
  "4663": "Robinhood Chain",
  "46630": "Robinhood Chain Testnet",
  "534352": "Scroll",
};

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord {
  return value && typeof value === "object" ? (value as UnknownRecord) : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function normalizedSymbol(value: unknown): string {
  return text(value).trim().toUpperCase();
}

function isStable(symbol: string): boolean {
  return STABLES.has(symbol.toUpperCase());
}

function assertApiCredentials(
  credentials: ProviderCredentials,
  passphrase = false,
): Required<Pick<ProviderCredentials, "apiKey" | "secretKey">> & {
  passphrase?: string;
} {
  const apiKey = credentials.apiKey?.trim();
  const secretKey = credentials.secretKey?.trim();
  const phrase = credentials.passphrase?.trim();
  if (!apiKey || !secretKey || (passphrase && !phrase)) {
    throw new ProviderError(
      passphrase
        ? "API Key, Secret Key, Passphrase를 모두 입력해 주세요."
        : "API Key와 Secret Key를 모두 입력해 주세요.",
      400,
    );
  }
  return { apiKey, secretKey, ...(phrase ? { passphrase: phrase } : {}) };
}

async function binanceSigned<T>(
  base: string,
  path: string,
  credentials: ProviderCredentials,
  params: Record<string, string | number> = {},
  method = "GET",
): Promise<T> {
  const { apiKey, secretKey } = assertApiCredentials(credentials);
  const query = new URLSearchParams({
    ...Object.fromEntries(
      Object.entries(params).map(([key, value]) => [key, String(value)]),
    ),
    timestamp: String(Date.now()),
    recvWindow: "7000",
  }).toString();
  const signature = await hmac(secretKey, query, "hex");
  return fetchJson<T>(`${base}${path}?${query}&signature=${signature}`, {
    method,
    headers: { ...binanceRequestHeaders(base), "X-MBX-APIKEY": apiKey },
  });
}

async function binanceSpotSigned<T>(
  path: string,
  credentials: ProviderCredentials,
  params: Record<string, string | number> = {},
  method = "GET",
): Promise<T> {
  return withBinanceSpotFailover((base) =>
    binanceSigned<T>(base, path, credentials, params, method),
  );
}

async function binanceFuturesSigned<T>(
  path: string,
  credentials: ProviderCredentials,
  params: Record<string, string | number> = {},
): Promise<T> {
  return withBinanceFuturesFailover((base) =>
    binanceSigned<T>(base, path, credentials, params),
  );
}

async function binanceMarketData<T>(path: string): Promise<T> {
  try {
    return await fetchJson<T>(`${BINANCE_MARKET_DATA_BASE}${path}`, {
      headers: binanceRequestHeaders(BINANCE_MARKET_DATA_BASE),
    });
  } catch {
    return withBinanceSpotFailover((base) =>
      fetchJson<T>(`${base}${path}`, { headers: binanceRequestHeaders(base) }),
    );
  }
}

type BinanceFuturesData = {
  mode: "USDⓈ-M" | "Portfolio Margin";
  transport: "rest" | "websocket" | "wallet";
  account: UnknownRecord;
  balances: UnknownRecord[];
  positions: UnknownRecord[];
  positionsComplete: boolean;
  warnings: string[];
};

type SettledRequests = [
  PromiseSettledResult<unknown>,
  PromiseSettledResult<unknown>,
  PromiseSettledResult<unknown>,
];

function settleBinanceFuturesData(
  mode: BinanceFuturesData["mode"],
  transport: BinanceFuturesData["transport"],
  [accountResult, balanceResult, positionResult]: SettledRequests,
): BinanceFuturesData {
  if (accountResult.status === "rejected" && balanceResult.status === "rejected") {
    throw accountResult.reason;
  }

  const account = accountResult.status === "fulfilled" ? record(accountResult.value) : {};
  const hasAccountEquity = ["totalMarginBalance", "totalWalletBalance"].some(key => finiteNumber(account[key]) !== null);
  const rawBalances = balanceResult.status === "fulfilled" && Array.isArray(balanceResult.value)
    ? balanceResult.value
    : Array.isArray(account.assets) ? account.assets : null;
  if (!hasAccountEquity && rawBalances === null) {
    throw new ProviderError("Binance 선물 잔고 응답을 확인할 수 없습니다.");
  }
  const balances = (rawBalances ?? []).map(record);
  const accountPositions = Array.isArray(account.positions) ? account.positions : null;
  const rawPositions = positionResult.status === "fulfilled" && Array.isArray(positionResult.value)
    ? positionResult.value : accountPositions;
  const positionsComplete = rawPositions !== null;
  const positions = (rawPositions ?? []).map(record);
  for (const position of positions) {
    const amount = requiredNumber(position.positionAmt, "Binance positionAmt");
    const mark = finiteNumber(position.markPrice) ?? (amount ? Math.abs(numberValue(position.notional) / amount) : 0);
    if (amount !== 0 && (!normalizedSymbol(position.symbol) || mark <= 0)) {
      throw new ProviderError("Binance 선물 포지션 정보를 확인할 수 없습니다.");
    }
  }
  const warnings: string[] = [];

  if (accountResult.status === "rejected") {
    warnings.push("선물 계정 요약 대신 잔고와 포지션을 합산했습니다.");
  }
  if (!positionsComplete) warnings.push("선물 포지션을 불러오지 못했습니다.");

  return { mode, transport, account, balances, positions, positionsComplete, warnings };
}

async function syncBinanceFuturesRest(
  credentials: ProviderCredentials,
): Promise<BinanceFuturesData> {
  // /fapi/v2/positionRisk is used instead of v3 because only v2 reports
  // leverage and margin type, which the positions table displays.
  const settled = await Promise.allSettled([
    binanceFuturesSigned<UnknownRecord>("/fapi/v3/account", credentials),
    binanceFuturesSigned<unknown[]>("/fapi/v3/balance", credentials),
    binanceFuturesSigned<unknown[]>("/fapi/v2/positionRisk", credentials),
  ]);
  return settleBinanceFuturesData("USDⓈ-M", "rest", settled);
}

async function syncBinanceFuturesWebSocket(
  credentials: ProviderCredentials,
): Promise<BinanceFuturesData> {
  const { apiKey, secretKey } = assertApiCredentials(credentials);
  const settled = await binanceFuturesWsRequests({ apiKey, secretKey }, [
    { method: "v2/account.status" },
    { method: "v2/account.balance" },
    { method: "account.position" },
  ]);
  return settleBinanceFuturesData(
    "USDⓈ-M",
    "websocket",
    settled as SettledRequests,
  );
}

async function syncBinanceFuturesPortfolioMargin(
  credentials: ProviderCredentials,
): Promise<BinanceFuturesData> {
  const settled = await Promise.allSettled([
    binanceSigned<UnknownRecord>(
      "https://papi.binance.com",
      "/papi/v2/um/account",
      credentials,
    ),
    binanceSigned<unknown[]>(
      "https://papi.binance.com",
      "/papi/v1/balance",
      credentials,
    ),
    binanceSigned<unknown[]>(
      "https://papi.binance.com",
      "/papi/v1/um/positionRisk",
      credentials,
    ),
  ]);
  return settleBinanceFuturesData("Portfolio Margin", "rest", settled);
}

async function syncBinanceFutures(
  credentials: ProviderCredentials,
): Promise<BinanceFuturesData> {
  let restError: unknown;
  try {
    return await syncBinanceFuturesRest(credentials);
  } catch (error) {
    restError = error;
  }

  // The REST hosts are CloudFront-fronted and reject Cloudflare egress IPs
  // with 403 (WAF). Only when the failure is about reaching Binance — not an
  // API-key or permission error — the WebSocket API is tried next; it runs on
  // Binance's own load balancers and accepts the same HMAC credentials.
  let wsError: unknown;
  if (isBinanceHostError(restError)) {
    try {
      const data = await syncBinanceFuturesWebSocket(credentials);
      data.warnings.push(
        "선물 REST API가 차단되어 WebSocket API로 선물 잔고와 포지션을 불러왔습니다.",
      );
      return data;
    } catch (error) {
      wsError = error;
    }
  }

  try {
    return await syncBinanceFuturesPortfolioMargin(credentials);
  } catch {
    if (wsError === undefined) throw restError;
    // Keep the REST status (so host-level failures stay retryable) but say
    // why every transport failed — the dashboard shows this text verbatim.
    const status = restError instanceof ProviderError ? restError.status : 502;
    throw new ProviderError(
      `REST: ${cleanProviderError(restError)} / WebSocket: ${cleanProviderError(wsError)}`,
      status,
    );
  }
}

// Last resort when every futures transport is blocked: the Spot host that is
// already reachable reports every wallet's total, including USDⓈ-M Futures,
// valued in BTC. Positions are not available on this path.
async function binanceFuturesWalletFallback(
  credentials: ProviderCredentials,
  prices: Map<string, number>,
  reason: unknown,
): Promise<BinanceFuturesData | null> {
  const btcUsd = prices.get("BTCUSDT") ?? prices.get("BTCUSDC") ?? 0;
  if (!btcUsd) return null;
  const wallets = await binanceSpotSigned<unknown[]>(
    "/sapi/v1/asset/wallet/balance",
    credentials,
  );
  const futuresWallet = array(wallets)
    .map(record)
    .find((wallet) => /USD.?-M Futures/i.test(text(wallet.walletName)));
  if (!futuresWallet) return null;
  const equityUsd = requiredNumber(futuresWallet.balance, "Binance wallet balance") * btcUsd;
  return {
    mode: "USDⓈ-M",
    transport: "wallet",
    account: { totalMarginBalance: equityUsd },
    balances: [],
    positions: [],
    positionsComplete: false,
    warnings: [
      `선물 API 접근이 차단되어 지갑 총액으로 선물 잔고만 표시했습니다. 오픈 포지션은 불러오지 못했습니다${
        binanceFuturesRelay() ? "" : " (relay/README.md의 고정 IP 중계 설정이 필요합니다)"
      }. 원인: ${cleanProviderError(reason)}`,
    ],
  };
}

function binanceFuturesEquityUsd(data: BinanceFuturesData): number {
  const walletTotal = finiteNumber(data.account.totalWalletBalance);
  const unrealized = finiteNumber(data.account.totalUnrealizedProfit);
  const margin = finiteNumber(data.account.totalMarginBalance);
  if (walletTotal !== null && unrealized !== null) return walletTotal + unrealized;
  if (margin !== null) return margin;
  if (walletTotal !== null) return walletTotal + (unrealized ?? data.positions.reduce(
    (sum, position) => sum + numberValue(position.unRealizedProfit ?? position.unrealizedProfit), 0,
  ));

  const walletBalanceUsd = data.balances.reduce((sum, row) => {
    const symbol = normalizedSymbol(row.asset);
    if (!isStable(symbol)) return sum;
    return sum + numberValue(row.balance ?? row.walletBalance);
  }, 0);
  const unrealizedPnlUsd = data.positions.length
    ? data.positions.reduce(
        (sum, row) =>
          sum + numberValue(row.unRealizedProfit ?? row.unrealizedProfit),
        0,
      )
    : data.balances.reduce(
        (sum, row) =>
          sum +
          (isStable(normalizedSymbol(row.asset))
            ? numberValue(row.crossUnPnl)
            : 0),
        0,
      );
  return walletBalanceUsd + unrealizedPnlUsd;
}

function binanceMarginMode(row: UnknownRecord): string {
  const raw = text(row.marginType).toLowerCase();
  if (raw === "isolated" || row.isolated === true || row.isolated === "true") {
    return "Isolated";
  }
  if (raw === "cross" || raw === "crossed") return "Cross";
  if (numberValue(row.isolatedWallet) > 0 || numberValue(row.isolatedMargin) > 0) {
    return "Isolated";
  }
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : "Cross";
}

function binancePrice(symbol: string, prices: Map<string, number>): number {
  if (isStable(symbol)) return 1;
  return prices.get(`${symbol}USDT`) ?? prices.get(`${symbol}USDC`) ?? 0;
}

type BinanceTrade = {
  price?: string;
  qty?: string;
  quoteQty?: string;
  commission?: string;
  commissionAsset?: string;
  isBuyer?: boolean;
};

function movingAverageFromTrades(
  symbol: string,
  trades: BinanceTrade[],
): number | null {
  let quantity = 0;
  let cost = 0;
  for (const trade of trades) {
    const tradeQuantity = positive(trade.qty);
    const quoteQuantity = positive(trade.quoteQty) || tradeQuantity * positive(trade.price);
    if (!tradeQuantity) continue;
    if (trade.isBuyer) {
      quantity += tradeQuantity;
      cost += quoteQuantity;
      if (normalizedSymbol(trade.commissionAsset) === symbol) {
        quantity -= positive(trade.commission);
      } else if (isStable(normalizedSymbol(trade.commissionAsset))) {
        cost += positive(trade.commission);
      }
    } else if (quantity > 0) {
      const disposed = Math.min(quantity, tradeQuantity);
      cost -= (cost / quantity) * disposed;
      quantity -= disposed;
    }
  }
  return quantity > 0 && cost > 0 ? cost / quantity : null;
}

async function syncBinance(
  credentials: ProviderCredentials,
): Promise<ProviderSnapshot> {
  assertApiCredentials(credentials);
  const warnings: string[] = [];
  const [spotResult, tickerResult, futuresResult, fundingResult] =
    await Promise.allSettled([
      binanceSpotSigned<UnknownRecord>(
        "/api/v3/account",
        credentials,
      ).then(response => {
        requiredArray(response?.balances, "Binance 현물 잔고");
        return response;
      }),
      binanceMarketData<unknown[]>("/api/v3/ticker/price").then(response => requiredArray(response, "Binance 시세")),
      syncBinanceFutures(credentials),
      binanceSpotSigned<unknown[]>(
        "/sapi/v1/asset/get-funding-asset",
        credentials,
        {},
        "POST",
      ).then(response => requiredArray(response, "Binance Funding 잔고")),
    ]);

  if (spotResult.status === "rejected" && futuresResult.status === "rejected") {
    throw spotResult.reason;
  }

  const prices = new Map<string, number>();
  if (tickerResult.status === "fulfilled") {
    for (const item of tickerResult.value) {
      const row = record(item);
      prices.set(normalizedSymbol(row.symbol), numberValue(row.price));
    }
  } else {
    warnings.push("일부 현물 시세를 불러오지 못했습니다.");
  }

  const holdings: NormalizedHolding[] = [];
  if (spotResult.status === "rejected") {
    warnings.push(
      `현물 계정을 불러오지 못했습니다: ${cleanProviderError(spotResult.reason)}`,
    );
  }
  const spotRows =
    spotResult.status === "fulfilled"
      ? array(spotResult.value.balances).map(record)
      : [];

  const candidates = spotRows
    .map((row) => {
      const symbol = normalizedSymbol(row.asset);
      const amount = requiredNumber(row.free, "Binance free") + requiredNumber(row.locked, "Binance locked");
      if (!symbol || amount < 0) throw new ProviderError("Binance 현물 잔고에 올바르지 않은 값이 있습니다.");
      const priceUsd = binancePrice(symbol, prices);
      return { row, symbol, amount, priceUsd, valueUsd: amount * priceUsd };
    })
    .filter((item) => item.amount > 0)
    .sort((a, b) => b.valueUsd - a.valueUsd);

  const averages = new Map<string, number>();
  const reconstructable = candidates
    .filter((item) => !isStable(item.symbol) && item.priceUsd > 0)
    .slice(0, 8);
  const tradeResults = await Promise.allSettled(
    reconstructable.map(async (item) => {
      const trades = await binanceSpotSigned<BinanceTrade[]>(
        "/api/v3/myTrades",
        credentials,
        { symbol: `${item.symbol}USDT`, limit: 1000 },
      );
      return [item.symbol, movingAverageFromTrades(item.symbol, trades)] as const;
    }),
  );
  for (const result of tradeResults) {
    if (result.status === "fulfilled" && result.value[1]) {
      averages.set(result.value[0], result.value[1]);
    }
  }

  for (const item of candidates) {
    holdings.push({
      symbol: item.symbol,
      venue: "Binance",
      account: "Spot",
      amount: item.amount,
      priceUsd: item.priceUsd,
      valueUsd: item.valueUsd,
      category: isStable(item.symbol) ? "cash" : "spot",
      averageEntryUsd: averages.get(item.symbol) ?? null,
    });
  }

  if (fundingResult.status === "fulfilled") {
    for (const item of fundingResult.value) {
      const row = record(item);
      const symbol = normalizedSymbol(row.asset);
      const amount = requiredNumber(row.free, "Binance Funding free") +
        ["freeze", "locked", "withdrawing"].reduce((sum, field) => sum +
          (row[field] == null ? 0 : requiredNumber(row[field], `Binance Funding ${field}`)), 0);
      const priceUsd = binancePrice(symbol, prices);
      if (!symbol || amount < 0) throw new ProviderError("Binance Funding 잔고가 올바르지 않습니다.");
      if (!amount) continue;
      holdings.push({
        symbol,
        venue: "Binance",
        account: "Funding",
        amount,
        priceUsd,
        valueUsd: amount * priceUsd,
        category: isStable(symbol) ? "cash" : "spot",
      });
    }
  } else {
    warnings.push("Funding 지갑 권한이 없어 Spot·선물만 동기화했습니다.");
  }

  let futures: BinanceFuturesData | null =
    futuresResult.status === "fulfilled" ? futuresResult.value : null;
  if (
    !futures &&
    futuresResult.status === "rejected" &&
    isBinanceHostError(futuresResult.reason)
  ) {
    try {
      futures = await binanceFuturesWalletFallback(
        credentials,
        prices,
        futuresResult.reason,
      );
    } catch {
      futures = null;
    }
  }

  if (futures) {
    warnings.push(...futures.warnings);
    const equity = binanceFuturesEquityUsd(futures);
    if (equity) {
      holdings.push({
        symbol: "USDT",
        venue: "Binance",
        account: `${futures.mode} equity`,
        amount: equity,
        priceUsd: 1,
        valueUsd: equity,
        category: "collateral",
      });
    }
  } else if (futuresResult.status === "rejected") {
    warnings.push(
      `선물 계정을 불러오지 못했습니다: ${cleanProviderError(futuresResult.reason)}`,
    );
  }

  const positions: NormalizedPosition[] = [];
  const riskRows = futures?.positions ?? [];
  for (const item of riskRows) {
    const row = record(item);
    const signedAmount = numberValue(row.positionAmt);
    if (!signedAmount) continue;
    const contract = normalizedSymbol(row.symbol);
    const markPriceUsd = finiteNumber(row.markPrice) ?? Math.abs(numberValue(row.notional) / signedAmount);
    const notionalUsd = Math.abs(numberValue(row.notional)) || Math.abs(signedAmount * markPriceUsd);
    positions.push({
      symbol: contract.replace(/(USDT|USDC)$/i, ""),
      venue: "Binance",
      side: signedAmount > 0 ? "LONG" : "SHORT",
      amount: Math.abs(signedAmount),
      notionalUsd,
      entryPriceUsd: numberValue(row.entryPrice),
      markPriceUsd,
      unrealizedPnlUsd: numberValue(row.unRealizedProfit ?? row.unrealizedProfit),
      liquidationPriceUsd: numberValue(row.liquidationPrice),
      leverage: numberValue(row.leverage) || 1,
      marginMode: binanceMarginMode(row),
    });
  }

  const unpriced = holdings.filter(holding => holding.amount !== 0 && holding.priceUsd <= 0);
  if (unpriced.length) warnings.push(`Binance ${unpriced.length}개 잔고의 시세를 확인할 수 없습니다. 수량은 유지됩니다.`);
  return {
    provider: "binance",
    accountNetUsd: holdings.reduce((sum, item) => sum + item.valueUsd, 0),
    holdings,
    positions,
    warnings,
    coverage: {
      spot: spotResult.status === "fulfilled",
      funding: fundingResult.status === "fulfilled",
      derivatives: futures != null,
      positions: futures?.positionsComplete ?? false,
      valuation: unpriced.length === 0,
    },
    syncedAt: new Date().toISOString(),
  };
}

async function bybitGet<T>(
  path: string,
  credentials: ProviderCredentials,
  params: Record<string, string> = {},
): Promise<T> {
  const { apiKey, secretKey } = assertApiCredentials(credentials);
  const timestamp = String(Date.now());
  const recvWindow = "7000";
  const query = new URLSearchParams(params).toString();
  const signature = await hmac(
    secretKey,
    `${timestamp}${apiKey}${recvWindow}${query}`,
    "hex",
  );
  return fetchJson<T>(`https://api.bybit.com${path}${query ? `?${query}` : ""}`, {
    headers: {
      "X-BAPI-API-KEY": apiKey,
      "X-BAPI-SIGN": String(signature),
      "X-BAPI-TIMESTAMP": timestamp,
      "X-BAPI-RECV-WINDOW": recvWindow,
    },
  });
}

function assertBybitResponse(response: unknown): UnknownRecord {
  const envelope = record(response);
  if (finiteNumber(envelope.retCode) !== 0) {
    throw new ProviderError(text(envelope.retMsg) ? `Bybit: ${text(envelope.retMsg)}` : "Bybit 응답의 성공 상태를 확인할 수 없습니다.", 502, text(envelope.retCode));
  }
  return record(envelope.result);
}

async function bybitPositions(credentials: ProviderCredentials, settleCoin: "USDT" | "USDC") {
  const positions: NormalizedPosition[] = [];
  const seenCursors = new Set<string>();
  const seenPositions = new Set<string>();
  let cursor = "";
  // Bounded pagination: never silently accept a truncated/repeated page set.
  for (let page = 0; page < 10; page++) {
    const response = assertBybitResponse(await bybitGet<unknown>(
      "/v5/position/list", credentials,
      { category: "linear", settleCoin, limit: "200", ...(cursor ? { cursor } : {}) },
    ));
    for (const item of requiredArray(response.list, "Bybit 포지션")) {
      const row = record(item);
      const size = requiredNumber(row.size, "Bybit size");
      if (size < 0) throw new ProviderError("Bybit 포지션 수량이 올바르지 않습니다.");
      if (size === 0) continue;
      const contract = normalizedSymbol(row.symbol);
      const side = text(row.side).toLowerCase();
      const markPriceUsd = requiredNumber(row.markPrice, "Bybit markPrice");
      const entryPriceUsd = requiredNumber(row.avgPrice, "Bybit avgPrice");
      if (!contract || !["buy", "sell"].includes(side) || markPriceUsd <= 0 || entryPriceUsd <= 0) {
        throw new ProviderError("Bybit 포지션 세부 정보가 올바르지 않습니다.");
      }
      const key = `${contract}:${text(row.positionIdx)}:${side}`;
      if (seenPositions.has(key)) throw new ProviderError("Bybit 포지션 페이지에 중복 항목이 있습니다.");
      seenPositions.add(key);
      positions.push({
        symbol: contract.replace(/(USDT|USDC|PERP)$/i, ""),
        contractSymbol: contract,
        venue: "Bybit",
        side: side === "sell" ? "SHORT" : "LONG",
        amount: size,
        notionalUsd: Math.abs(finiteNumber(row.positionValue) ?? size * markPriceUsd),
        entryPriceUsd, markPriceUsd,
        unrealizedPnlUsd: requiredNumber(row.unrealisedPnl, "Bybit unrealisedPnl"),
        liquidationPriceUsd: numberValue(row.liqPrice),
        leverage: numberValue(row.leverage),
        // UTA tradeMode is deprecated and always 0. Account info is authoritative.
        marginMode: "—",
      });
    }
    if (response.nextPageCursor == null || response.nextPageCursor === "") return positions;
    if (typeof response.nextPageCursor !== "string" || seenCursors.has(response.nextPageCursor)) {
      throw new ProviderError("Bybit 포지션 페이지 커서가 올바르지 않습니다.");
    }
    cursor = response.nextPageCursor;
    seenCursors.add(cursor);
  }
  throw new ProviderError("Bybit 포지션 조회 페이지 한도를 초과했습니다.");
}

async function syncBybit(credentials: ProviderCredentials): Promise<ProviderSnapshot> {
  const [wallet, usdtPositions, usdcPositions, accountInfo] = await Promise.all([
    bybitGet<unknown>("/v5/account/wallet-balance", credentials, { accountType: "UNIFIED" }),
    bybitPositions(credentials, "USDT"),
    bybitPositions(credentials, "USDC"),
    bybitGet<unknown>("/v5/account/info", credentials)
      .then(assertBybitResponse).catch(() => null),
  ]);
  const accounts = requiredArray(assertBybitResponse(wallet).list, "Bybit 계정").map(record);
  const account = accounts.find(row => row.accountType === "UNIFIED");
  if (!account) throw new ProviderError("Bybit UNIFIED 계정 응답을 확인할 수 없습니다.");
  const holdings: NormalizedHolding[] = [];
  for (const item of requiredArray(account.coin, "Bybit 자산")) {
    const row = record(item);
    const symbol = normalizedSymbol(row.coin);
    const equity = requiredNumber(row.equity, "Bybit equity");
    const valueUsd = requiredNumber(row.usdValue, "Bybit usdValue");
    if (!symbol) throw new ProviderError("Bybit 자산 종목을 확인할 수 없습니다.");
    if (!equity && !valueUsd) continue;
    holdings.push({
      symbol, venue: "Bybit", account: "Unified", amount: equity,
      priceUsd: equity ? valueUsd / equity : isStable(symbol) ? 1 : 0,
      valueUsd, category: isStable(symbol) ? "collateral" : "spot",
      averageEntryUsd: numberValue(row.avgPrice) || null,
    });
  }
  const holdingTotal = holdings.reduce((sum, item) => sum + item.valueUsd, 0);
  // Explicit zero equity is valid. Isolated margin may omit account-wide totals.
  const accountNetUsd = finiteNumber(account.totalEquity) ?? holdingTotal;
  if (Math.abs(accountNetUsd - holdingTotal) > 0.01) {
    holdings.push({
      symbol: "USDT", venue: "Bybit", account: "Unified adjustment",
      amount: accountNetUsd - holdingTotal, priceUsd: 1,
      valueUsd: accountNetUsd - holdingTotal, category: "collateral",
    });
  }
  const modes: Record<string, string> = { ISOLATED_MARGIN: "Isolated", REGULAR_MARGIN: "Cross", PORTFOLIO_MARGIN: "Portfolio" };
  const mode = modes[text(accountInfo?.marginMode)] ?? "—";
  const positions = [...usdtPositions, ...usdcPositions].map(position => ({ ...position, marginMode: mode }));
  const contracts = positions.map(position => `${position.contractSymbol}:${position.side}`);
  if (new Set(contracts).size !== contracts.length) throw new ProviderError("Bybit 결제통화 간 중복 포지션을 확인했습니다.");
  return {
    provider: "bybit", accountNetUsd, holdings, positions,
    warnings: ["Bybit: USDT·USDC 선물만 조회합니다. Inverse·옵션·별도 Funding 계정은 포함하지 않습니다.",
      ...(mode === "—" && positions.length ? ["Bybit 마진 모드를 확인하지 못했습니다."] : [])],
    coverage: { spot: true, derivatives: true, positions: true },
    syncedAt: new Date().toISOString(),
  };
}

async function bitgetGet<T>(
  path: string,
  credentials: ProviderCredentials,
  params: Record<string, string> = {},
): Promise<T> {
  const { apiKey, secretKey, passphrase } = assertApiCredentials(credentials, true);
  const timestamp = String(Date.now());
  const query = new URLSearchParams(params).toString();
  const pathWithQuery = `${path}${query ? `?${query}` : ""}`;
  const signature = await hmac(
    secretKey,
    `${timestamp}GET${pathWithQuery}`,
    "base64",
  );
  // api.bitget.com sits behind Cloudflare's WAF, which answers requests that
  // carry no User-Agent (the Workers default) with an HTML 403 instead of a
  // Bitget error body. Bitget also documents Content-Type as required.
  return fetchJson<T>(`https://api.bitget.com${pathWithQuery}`, {
    headers: {
      "ACCESS-KEY": apiKey,
      "ACCESS-SIGN": String(signature),
      "ACCESS-PASSPHRASE": passphrase ?? "",
      "ACCESS-TIMESTAMP": timestamp,
      "Content-Type": "application/json",
      "User-Agent": "BlackLedger/1.0 (personal portfolio dashboard)",
      locale: "en-US",
    },
  });
}

function assertBitgetResponse(value: unknown) {
  const response = record(value);
  if (text(response.code) !== "00000") {
    const code = text(response.code);
    throw new ProviderError(
      `Bitget ${code}: ${text(response.msg) || "조회에 실패했습니다."} (통합 계정은 UTA 관리·거래 읽기 권한을 확인해 주세요.)`,
      502,
      code,
    );
  }
}

function bitgetNumber(value: unknown, field: string): number {
  if (finiteNumber(value) === null) {
    throw new ProviderError(`Bitget 응답의 ${field} 값을 확인할 수 없습니다.`);
  }
  return Number(value);
}

function bitgetPositions(data: unknown, unified: boolean, category = "USDT-FUTURES"): NormalizedPosition[] {
  // Accept a direct data array as well as the documented UTA data.list.
  // UTA also represents an empty category as data: { list: null }.
  // Only the explicit nested null is empty; missing lists/data still fail.
  // The caller has already checked that the API envelope reports success.
  const nestedList = record(data).list;
  const rows = unified && !Array.isArray(data)
    ? nestedList === null ? [] : nestedList
    : data;
  if (!Array.isArray(rows)) {
    // Describe only types and known container fields, never account values.
    const dataType = data === null ? "null" : typeof data;
    const list = record(data).list;
    const listType = list === null ? "null" : typeof list;
    throw new ProviderError(
      `Bitget ${unified ? "UTA" : "Classic"} ${category} 포지션 응답에 목록이 없습니다 (data=${dataType}, list=${listType}). 이전 동기화 데이터를 유지합니다.`,
    );
  }
  return rows.flatMap((item) => {
    const row = record(item);
    // total includes quantities frozen by closing orders; available alone can be zero.
    const amount = bitgetNumber(row.total ?? row.available, "total");
    if (amount < 0) throw new ProviderError("Bitget 포지션 수량을 확인할 수 없습니다.");
    if (!amount) return [];
    const side = text(unified ? row.posSide : row.holdSide).toLowerCase();
    if (side !== "long" && side !== "short") {
      throw new ProviderError("Bitget 포지션 방향을 확인할 수 없습니다.");
    }
    const markPriceUsd = bitgetNumber(row.markPrice, "markPrice");
    if (!normalizedSymbol(row.symbol) || markPriceUsd <= 0) {
      throw new ProviderError("Bitget 포지션 종목 또는 가격을 확인할 수 없습니다.");
    }
    return [{
      symbol: normalizedSymbol(row.symbol).replace(/(USDT|USDC)(-FUTURES)?$/i, ""),
      venue: "Bitget",
      side: side === "short" ? "SHORT" as const : "LONG" as const,
      amount,
      notionalUsd: Math.abs(numberValue(row.notionalUsd)) || amount * markPriceUsd,
      entryPriceUsd: bitgetNumber(unified ? row.avgPrice : row.openPriceAvg, "entryPrice"),
      markPriceUsd,
      unrealizedPnlUsd: bitgetNumber(unified ? row.unrealisedPnl : row.unrealizedPL, "unrealisedPnl"),
      liquidationPriceUsd: numberValue(row.liquidationPrice),
      leverage: numberValue(row.leverage) || 1,
      marginMode: text(row.marginMode) || "—",
    }];
  });
}

async function syncBitgetUnified(
  credentials: ProviderCredentials,
  assetsResponse: UnknownRecord,
): Promise<ProviderSnapshot> {
  const assets = record(assetsResponse.data);
  if (!Array.isArray(assets.assets) || finiteNumber(assets.accountEquity) === null) {
    throw new ProviderError("Bitget 통합 계정 자산 응답을 확인할 수 없습니다.");
  }
  // BL supports linear USDT/USDC perpetuals. Their quantity and PnL units
  // match NormalizedPosition; inverse Coin-M contracts need a separate adapter.
  const responses = await Promise.all(["USDT-FUTURES", "USDC-FUTURES"].map(async (category) => {
    const response = await bitgetGet<UnknownRecord>("/api/v3/position/current-position", credentials, { category });
    assertBitgetResponse(response);
    return bitgetPositions(response.data, true, category);
  }));
  const positions = responses.flat();
  const holdings: NormalizedHolding[] = assets.assets.flatMap((item) => {
    const row = record(item);
    const amount = bitgetNumber(row.equity, "equity");
    const valueUsd = bitgetNumber(row.usdValue, "usdValue");
    if (!amount && !valueUsd) return [];
    return [{
      symbol: normalizedSymbol(row.coin),
      venue: "Bitget",
      account: "Unified account",
      amount,
      priceUsd: amount ? valueUsd / amount : 0,
      valueUsd,
      category: "collateral" as const,
    }];
  });
  const accountNetUsd = numberValue(assets.accountEquity);
  // Account equity is authoritative. Shared collateral and unrealised PnL
  // must only count once, rather than adding legacy spot/futures balances.
  const adjustment = accountNetUsd - holdings.reduce((sum, item) => sum + item.valueUsd, 0);
  if (Math.abs(adjustment) > 0.00000001) {
    holdings.push({
      symbol: "USDT", venue: "Bitget", account: "Unified equity adjustment",
      amount: adjustment, priceUsd: 1, valueUsd: adjustment, category: "collateral",
    });
  }
  return {
    provider: "bitget", accountNetUsd, holdings, positions,
    warnings: ["Bitget 통합 계정: USDT·USDC 선물을 조회합니다. Coin-M 선물·별도 펀딩 계정은 포함하지 않습니다."],
    syncedAt: new Date().toISOString(),
  };
}

async function syncBitget(
  credentials: ProviderCredentials,
): Promise<ProviderSnapshot> {
  // 25245 explicitly means a Classic account. Auth, permission, WAF and
  // transport failures must not silently fall back to an empty v2 snapshot.
  let unifiedAssets: UnknownRecord | undefined;
  try {
    unifiedAssets = await bitgetGet<UnknownRecord>("/api/v3/account/assets", credentials);
    assertBitgetResponse(unifiedAssets);
  } catch (error) {
    if (!(error instanceof ProviderError) || error.code !== "25245") throw error;
    unifiedAssets = undefined;
  }
  if (unifiedAssets) return syncBitgetUnified(credentials, unifiedAssets);

  const [spot, futures, positionsResponse, tickersResponse] = await Promise.all([
    bitgetGet<UnknownRecord>("/api/v2/spot/account/assets", credentials),
    bitgetGet<UnknownRecord>("/api/v2/mix/account/accounts", credentials, {
      productType: "USDT-FUTURES",
    }),
    bitgetGet<UnknownRecord>("/api/v2/mix/position/all-position", credentials, {
      productType: "USDT-FUTURES",
      marginCoin: "USDT",
    }),
    fetchJson<UnknownRecord>("https://api.bitget.com/api/v2/spot/market/tickers"),
  ]);
  assertBitgetResponse(spot);
  assertBitgetResponse(futures);
  assertBitgetResponse(positionsResponse);
  assertBitgetResponse(tickersResponse);

  const prices = new Map<string, { price: number; change: number }>();
  for (const item of requiredArray(tickersResponse.data, "Bitget 시세")) {
    const row = record(item);
    prices.set(normalizedSymbol(row.symbol), {
      price: numberValue(row.lastPr),
      change: numberValue(row.change24h) * 100,
    });
  }

  const holdings: NormalizedHolding[] = [];
  for (const item of requiredArray(spot.data, "Bitget 현물 잔고")) {
    const row = record(item);
    const symbol = normalizedSymbol(row.coin);
    const amount = requiredNumber(row.available, "Bitget available") +
      (row.frozen == null ? 0 : requiredNumber(row.frozen, "Bitget frozen")) +
      (row.locked == null ? 0 : requiredNumber(row.locked, "Bitget locked"));
    const market = prices.get(`${symbol}USDT`);
    const priceUsd = isStable(symbol) ? 1 : market?.price ?? 0;
    const suppliedValue = numberValue(row.usdtValue ?? row.usdValue);
    const valueUsd = suppliedValue || amount * priceUsd;
    if (!symbol || amount < 0) throw new ProviderError("Bitget 현물 잔고가 올바르지 않습니다.");
    if (!amount) continue;
    holdings.push({
      symbol,
      venue: "Bitget",
      account: "Spot",
      amount,
      priceUsd: priceUsd || valueUsd / amount,
      valueUsd,
      category: isStable(symbol) ? "cash" : "spot",
      averageEntryUsd: numberValue(row.avgPrice) || null,
      change24Pct: market?.change ?? null,
    });
  }

  if (text(futures.code) === "00000") {
    for (const item of requiredArray(futures.data, "Bitget 선물 잔고")) {
      const row = record(item);
      const equity = requiredNumber(row.accountEquity ?? row.usdtEquity, "Bitget accountEquity");
      if (!equity) continue;
      const symbol = normalizedSymbol(row.marginCoin) || "USDT";
      holdings.push({
        symbol,
        venue: "Bitget",
        account: "USDT Futures equity",
        amount: equity,
        priceUsd: isStable(symbol) ? 1 : binancePrice(symbol, new Map()),
        valueUsd: equity,
        category: "collateral",
      });
    }
  }

  const positions = bitgetPositions(positionsResponse.data, false);
  const unpriced = holdings.filter(holding => holding.amount !== 0 && holding.priceUsd <= 0);

  return {
    provider: "bitget",
    accountNetUsd: holdings.reduce((sum, item) => sum + item.valueUsd, 0),
    holdings,
    positions,
    warnings: unpriced.length ? [`Bitget: ${unpriced.length}개 잔고의 시세 미확인. 수량은 유지됩니다.`] : [],
    coverage: { spot: true, derivatives: true, positions: true, valuation: unpriced.length === 0 },
    syncedAt: new Date().toISOString(),
  };
}

async function koreanJwt(
  credentials: ProviderCredentials,
  includeTimestamp: boolean,
): Promise<string> {
  const { apiKey, secretKey } = assertApiCredentials(credentials);
  return jwtHs256(
    {
      access_key: apiKey,
      nonce: crypto.randomUUID(),
      ...(includeTimestamp ? { timestamp: Date.now() } : {}),
    },
    secretKey,
  );
}

type KoreanVenue = "Upbit" | "Bithumb";

async function koreanTicker(
  base: string,
  markets: string[],
): Promise<Map<string, { priceKrw: number; change24Pct: number }>> {
  const result = new Map<string, { priceKrw: number; change24Pct: number }>();
  for (let index = 0; index < markets.length; index += 80) {
    const chunk = markets.slice(index, index + 80);
    if (!chunk.length) continue;
    const rows = await fetchJson<unknown[]>(
      `${base}/v1/ticker?markets=${encodeURIComponent(chunk.join(","))}`,
    );
    for (const item of requiredArray(rows, "원화 시세")) {
      const row = record(item);
      result.set(normalizedSymbol(row.market), {
        priceKrw: numberValue(row.trade_price),
        change24Pct: numberValue(row.signed_change_rate) * 100,
      });
    }
  }
  return result;
}

async function syncKoreanExchange(
  provider: "upbit" | "bithumb",
  credentials: ProviderCredentials,
): Promise<ProviderSnapshot> {
  const venue: KoreanVenue = provider === "upbit" ? "Upbit" : "Bithumb";
  const base = provider === "upbit" ? "https://api.upbit.com" : "https://api.bithumb.com";
  const token = await koreanJwt(credentials, provider === "bithumb");
  const accounts = await fetchJson<unknown[]>(`${base}/v1/accounts`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const accountRows = requiredArray(accounts, "원화 거래소 잔고").map(record);
  const markets = accountRows
    .filter(row => requiredNumber(row.balance, "balance") + requiredNumber(row.locked, "locked") > 0)
    .map((row) => normalizedSymbol(row.currency))
    .filter((symbol) => symbol && symbol !== "KRW")
    .map((symbol) => `KRW-${symbol}`);
  if (!markets.includes("KRW-USDT")) markets.push("KRW-USDT");
  const tickers = await koreanTicker(base, markets);
  const fxKrw = tickers.get("KRW-USDT")?.priceKrw || 1382;
  const holdings: NormalizedHolding[] = [];

  for (const row of accountRows) {
    const symbol = normalizedSymbol(row.currency);
    const amount = requiredNumber(row.balance, "balance") + requiredNumber(row.locked, "locked");
    if (!symbol || amount < 0) throw new ProviderError("원화 거래소 잔고 응답이 올바르지 않습니다.");
    if (!amount) continue;
    if (symbol === "KRW") {
      holdings.push({
        symbol,
        venue,
        account: "KRW Spot",
        amount,
        priceUsd: 1 / fxKrw,
        valueUsd: amount / fxKrw,
        category: "cash",
        averageEntryUsd: 1 / fxKrw,
      });
      continue;
    }
    const ticker = tickers.get(`KRW-${symbol}`);
    const priceKrw = ticker?.priceKrw ?? 0;
    holdings.push({
      symbol,
      venue,
      account: "KRW Spot",
      amount,
      priceUsd: priceKrw / fxKrw,
      valueUsd: (amount * priceKrw) / fxKrw,
      category: isStable(symbol) ? "cash" : "spot",
      averageEntryUsd: numberValue(row.avg_buy_price) / fxKrw || null,
      change24Pct: ticker?.change24Pct ?? null,
    });
  }

  const missing = holdings.filter(holding => holding.amount > 0 && holding.priceUsd <= 0);
  const warnings = [
    ...(missing.length ? [`${venue}: ${missing.length}개 자산의 원화 시세를 확인할 수 없습니다. 수량은 유지됩니다.`] : []),
    ...(!tickers.get("KRW-USDT")?.priceKrw ? ["실시간 KRW/USDT 환율을 확인하지 못해 기존 기준환율을 적용했습니다."] : []),
  ];
  return {
    provider,
    accountNetUsd: holdings.reduce((sum, item) => sum + item.valueUsd, 0),
    holdings, positions: [], warnings,
    coverage: { spot: true, valuation: missing.length === 0 },
    syncedAt: new Date().toISOString(),
  };
}

async function okxGet<T>(
  path: string,
  params: Record<string, string>,
  credentials: ProviderCredentials,
): Promise<T> {
  const { apiKey, secretKey, passphrase } = assertApiCredentials(credentials, true);
  const query = new URLSearchParams(params).toString();
  const pathWithQuery = query ? `${path}?${query}` : path;
  const timestamp = new Date().toISOString();
  const signature = await hmac(
    secretKey,
    `${timestamp}GET${pathWithQuery}`,
    "base64",
  );
  return fetchJson<T>(`https://web3.okx.com${pathWithQuery}`, {
    headers: {
      "OK-ACCESS-KEY": apiKey,
      "OK-ACCESS-SIGN": String(signature),
      "OK-ACCESS-PASSPHRASE": passphrase ?? "",
      "OK-ACCESS-TIMESTAMP": timestamp,
    },
  });
}

const HYPEREVM_CHAIN = "999";
const HYPEREVM_RPC = "https://rpc.hyperliquid.xyz/evm";

async function hyperEvmHoldings(address: string): Promise<{
  holdings: NormalizedHolding[];
  warnings: string[];
  ok: boolean;
}> {
  const short = `${address.slice(0, 6)}…${address.slice(-4)}`;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return { holdings: [], warnings: [`${short}: HyperEVM 주소 형식이 올바르지 않습니다.`], ok: false };
  }

  let amount: number;
  try {
    const response = record(await fetchJson<unknown>(HYPEREVM_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBalance",
        params: [address, "latest"],
      }),
    }));
    const balance = response.result;
    if (typeof balance !== "string" || !/^0x[0-9a-fA-F]+$/.test(balance)) {
      throw new ProviderError(text(record(response.error).message) || "HyperEVM RPC 응답을 읽을 수 없습니다.");
    }
    amount = Number(BigInt(balance)) / 1e18;
    if (!Number.isFinite(amount)) throw new ProviderError("HyperEVM HYPE 잔고가 올바르지 않습니다.");
  } catch (error) {
    return {
      holdings: [],
      warnings: [`${short}: HyperEVM HYPE 잔고 조회 실패: ${cleanProviderError(error)}`],
      ok: false,
    };
  }

  if (amount === 0) return { holdings: [], warnings: [], ok: true };

  try {
    const response = record(await fetchJson<unknown>(
      "https://coins.llama.fi/prices/current/coingecko:hyperliquid",
    ));
    const priceUsd = positive(record(record(response.coins)["coingecko:hyperliquid"]).price);
    if (!priceUsd) throw new ProviderError("HYPE 가격을 확인할 수 없습니다.");
    return {
      holdings: [{
        symbol: "HYPE",
        venue: "OKX Wallet",
        account: `HyperEVM · ${short}`,
        chain: HYPEREVM_CHAIN,
        amount,
        priceUsd,
        valueUsd: amount * priceUsd,
        category: "wallet",
      }],
      warnings: [],
      ok: true,
    };
  } catch (error) {
    return {
      holdings: [{ symbol: "HYPE", venue: "OKX Wallet", account: `HyperEVM · ${short}`, chain: HYPEREVM_CHAIN,
        amount, priceUsd: 0, valueUsd: 0, category: "wallet" }],
      warnings: [`${short}: HyperEVM HYPE 가격 조회 실패: ${cleanProviderError(error)}`],
      ok: true,
    };
  }
}

async function syncOkxWallet(
  credentials: ProviderCredentials,
): Promise<ProviderSnapshot> {
  assertApiCredentials(credentials, true);
  const pairs = Array.from(
    new Map(
      (Array.isArray(credentials.walletEntries) ? credentials.walletEntries : [])
        .flatMap((entry) => {
          const rawAddress = entry.address?.trim();
          if (!rawAddress || rawAddress.length > 128 || /\s/.test(rawAddress)) return [];
          const address = /^0x[0-9a-fA-F]{40}$/.test(rawAddress) ? rawAddress.toLowerCase() : rawAddress;
          return (entry.chains ?? [])
            .map(String)
            .map((chain) => chain.trim())
            .filter((chain) => /^\d{1,10}$/.test(chain))
            .map((chain) => [`${chain}:${address}`, { address, chain }] as const);
        }),
    ).values(),
  );
  if (!pairs.length) {
    throw new ProviderError("조회할 공개 지갑 주소와 체인을 한 개 이상 입력해 주세요.", 400);
  }
  if (pairs.length > 50) {
    throw new ProviderError("지갑 주소와 체인의 조합은 최대 50개까지 연결할 수 있습니다.", 400);
  }

  // An unsupported chain makes OKX reject the entire address request. Check the
  // balance API's supported chains first, then keep one batched request per address.
  const supportedResponse = await okxGet<UnknownRecord>(
    "/api/v6/dex/balance/supported/chain",
    {},
    credentials,
  );
  const supportedChains = new Set(
    array(supportedResponse.data)
      .map((item) => text(record(item).chainIndex))
      .filter(Boolean),
  );
  if (text(supportedResponse.code) !== "0" || !supportedChains.size) {
    throw new ProviderError(
      text(supportedResponse.msg) || "OKX Wallet 지원 체인 목록을 확인하지 못했습니다.",
      502,
    );
  }

  const unsupportedByAddress = new Map<string, string[]>();
  const byAddress = new Map<string, string[]>();
  for (const pair of pairs) {
    if (pair.chain === HYPEREVM_CHAIN) continue;
    const target = supportedChains.has(pair.chain) ? byAddress : unsupportedByAddress;
    const chains = target.get(pair.address) ?? [];
    chains.push(pair.chain);
    target.set(pair.address, chains);
  }
  const hyperAddresses = Array.from(new Set(pairs
    .filter((pair) => pair.chain === HYPEREVM_CHAIN)
    .map((pair) => pair.address)));
  if (!byAddress.size && !hyperAddresses.length) {
    throw new ProviderError("OKX Wallet 잔고 API가 입력한 체인을 지원하지 않습니다.", 400);
  }

  const settled: Array<{
    address: string;
    chains: string[];
    response?: UnknownRecord;
    error?: string;
  }> = [];
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let index = 0;
  for (const [address, chains] of byAddress) {
    if (index > 0) await sleep(350);
    index += 1;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await okxGet<UnknownRecord>(
          "/api/v6/dex/balance/all-token-balances-by-address",
          { address, chains: chains.join(","), excludeRiskToken: "0" },
          credentials,
        );
        if (text(response.code) !== "0") {
          throw new ProviderError(
            text(response.msg) || "OKX Wallet 조회에 실패했습니다.",
            text(response.code) === "50011" ? 429 : 502,
          );
        }
        for (const group of requiredArray(response.data, "OKX 지갑 잔고")) {
          requiredArray(record(group).tokenAssets, "OKX 토큰 잔고");
        }
        settled.push({ address, chains, response });
        break;
      } catch (error) {
        const rateLimited =
          error instanceof ProviderError &&
          (error.status === 429 || /too many requests/i.test(error.message));
        if (rateLimited && attempt < 2) {
          await sleep(1200 * (attempt + 1));
          continue;
        }
        settled.push({ address, chains, error: cleanProviderError(error) });
        break;
      }
    }
  }

  const successful = settled.filter((result) => result.response);
  const hyperResults = await Promise.all(hyperAddresses.map(hyperEvmHoldings));
  if (settled.some(result => result.error) || hyperResults.some(result => !result.ok)) {
    throw new ProviderError(
      settled[0]?.error || hyperResults[0]?.warnings[0] || "지갑 잔고를 조회하지 못했습니다.",
    );
  }

  const holdings: NormalizedHolding[] = hyperResults.flatMap((result) => result.holdings);
  for (const { address, response } of successful) {
    if (!response) continue;
    const shortAddress = address.length > 12
      ? `${address.slice(0, 6)}…${address.slice(-4)}`
      : address;
    const seenTokens = new Set<string>();
    for (const group of array(response.data)) {
      for (const item of array(record(group).tokenAssets)) {
        const row = record(item);
        const symbol = normalizedSymbol(row.symbol);
        if (row.isRiskToken === true || row.isRiskToken === "true") continue;
        const amount = requiredNumber(row.balance, "OKX balance");
        const priceUsd = positive(row.tokenPrice);
        if (!symbol || amount < 0) throw new ProviderError("OKX 토큰 잔고의 형식이 올바르지 않습니다.");
        if (!amount) continue;
        const chain = text(row.chainIndex);
        if (!chain || !(byAddress.get(address) ?? []).includes(chain)) throw new ProviderError("OKX 응답 체인이 조회 대상과 일치하지 않습니다.");
        const contract = text(row.tokenContractAddress);
        const tokenKey = JSON.stringify([chain, contract ? (/^0x[0-9a-f]+$/i.test(contract) ? contract.toLowerCase() : contract) : symbol]);
        if (seenTokens.has(tokenKey)) throw new ProviderError("OKX 토큰 잔고에 중복 항목이 있습니다.");
        seenTokens.add(tokenKey);
        holdings.push({
          symbol,
          venue: "OKX Wallet",
          account: `${CHAIN_NAMES[chain] ?? `Chain ${chain}`} · ${shortAddress}`,
          chain,
          amount,
          priceUsd,
          valueUsd: amount * priceUsd,
          category: "wallet",
        });
      }
    }
  }

  const unpriced = holdings.filter(holding => holding.priceUsd <= 0);
  return {
    provider: "okx_wallet",
    accountNetUsd: holdings.reduce((sum, item) => sum + item.valueUsd, 0),
    holdings,
    positions: [],
    coverage: { spot: true, valuation: unpriced.length === 0, walletBalances: unsupportedByAddress.size === 0 },
    warnings: [
      ...(unpriced.length ? [`OKX Wallet: ${unpriced.length}개 잔고의 시세 미확인. 수량은 유지됩니다.`] : []),
      ...hyperResults.flatMap((result) => result.warnings),
      ...Array.from(unsupportedByAddress, ([address, chains]) =>
        `${address.slice(0, 6)}…${address.slice(-4)}: ${chains
          .map((chain) => CHAIN_NAMES[chain] ?? `Chain ${chain}`)
          .join(", ")} 체인은 OKX Wallet 잔고 API에서 지원하지 않아 제외했습니다.`,
      ),
      ...settled
        .filter((result) => result.error)
        .map(
          (result) =>
            `${result.address.slice(0, 6)}…${result.address.slice(-4)} (${result.chains
              .map((chain) => CHAIN_NAMES[chain] ?? `Chain ${chain}`)
              .join(", ")}) 조회 실패: ${result.error}`,
        ),
    ],
    syncedAt: new Date().toISOString(),
  };
}

// Arcus account reads are public. Never accept or store an API signing key for this path.
async function syncArcus(credentials: ProviderCredentials): Promise<ProviderSnapshot> {
  const address = credentials.arcusAddress?.trim() ?? "";
  const accountIndex = credentials.arcusAccountIndex ?? 0;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new ProviderError("Arcus에서 사용하는 EVM 지갑 주소를 입력해 주세요.", 400);
  }
  if (!Number.isInteger(accountIndex) || accountIndex < 0 || accountIndex > 9) {
    throw new ProviderError("Arcus 서브계정 번호는 0부터 9까지 입력해 주세요.", 400);
  }

  const params = new URLSearchParams({ address, accountIndex: String(accountIndex) });
  let account: UnknownRecord;
  try {
    account = record(await fetchJson<unknown>(`https://api.arcus.xyz/v1/account?${params}`));
  } catch (error) {
    if (error instanceof ProviderError && error.status === 404) {
      throw new ProviderError("Arcus에서 이 주소의 계정을 찾지 못했습니다. 지갑 주소와 서브계정 번호를 확인해 주세요.", 404);
    }
    throw error;
  }
  const equity = finiteNumber(account.equity);
  if (equity === null || text(account.address).toLowerCase() !== address.toLowerCase() || !account.positions || typeof account.positions !== "object" || Array.isArray(account.positions)) {
    throw new ProviderError("Arcus 계정 응답에서 평가액 또는 포지션을 확인할 수 없습니다.", 502);
  }

  const rawPositions = record(account.positions);
  const warnings: string[] = [];
  const positions: NormalizedPosition[] = [];
  if (Object.keys(rawPositions).length) {
    try {
      const marketsResponse = record(await fetchJson<unknown>("https://api.arcus.xyz/v1/markets"));
      const markets = array(marketsResponse.markets).map(record);
      const byId = new Map(markets.map((market) => [String(market.marketId), market]));
      for (const [marketId, value] of Object.entries(rawPositions)) {
        const position = record(value);
        const market = byId.get(marketId);
        const size = Number(position.size ?? position.positionSize);
        const markPrice = Number(market?.markPrice ?? market?.oraclePrice ?? position.markPrice);
        const entryPrice = Number(position.entryPrice ?? position.averageEntryPrice);
        const name = text(market?.baseAsset ?? market?.marketDisplayName);
        if (size === 0) continue;
        if (!Number.isFinite(size) || !Number.isFinite(markPrice) || markPrice <= 0 || !name) {
          throw new ProviderError("Arcus 포지션 세부 정보를 읽을 수 없습니다.");
        }
        const symbol = name.replace(/-USD$/, "").toUpperCase();
        const unrealizedPnl = Number(position.unrealizedPnl ?? position.unrealizedPnlUsd);
        positions.push({
          symbol,
          venue: "Arcus Perps",
          side: size > 0 ? "LONG" : "SHORT",
          amount: Math.abs(size),
          notionalUsd: Math.abs(size * markPrice),
          entryPriceUsd: Number.isFinite(entryPrice) ? entryPrice : 0,
          markPriceUsd: markPrice,
          unrealizedPnlUsd: Number.isFinite(unrealizedPnl)
            ? unrealizedPnl
            : Number.isFinite(entryPrice) ? (markPrice - entryPrice) * size : 0,
          liquidationPriceUsd: numberValue(position.liquidationPrice),
          leverage: numberValue(position.leverage),
          marginMode: text(position.marginMode ?? "CROSS"),
        });
      }
    } catch (error) {
      throw new ProviderError(`Arcus 포지션 시장 정보를 조회하지 못했습니다: ${cleanProviderError(error)}`);
    }
  }

  return {
    provider: "arcus",
    accountNetUsd: equity,
    holdings: equity === 0 ? [] : [{
      symbol: "USDG",
      venue: "Arcus Perps",
      account: `Subaccount ${accountIndex}`,
      amount: equity,
      priceUsd: 1,
      valueUsd: equity,
      category: "collateral",
    }],
    positions,
    warnings,
    coverage: { derivatives: true },
    syncedAt: new Date().toISOString(),
  };
}

async function readProvider(
  provider: Provider,
  credentials: ProviderCredentials,
): Promise<ProviderSnapshot> {
  switch (provider) {
    case "binance":
      return syncBinance(credentials);
    case "bybit":
      return syncBybit(credentials);
    case "bitget":
      return syncBitget(credentials);
    case "upbit":
    case "bithumb":
      return syncKoreanExchange(provider, credentials);
    case "okx_wallet":
      return syncOkxWallet(credentials);
    case "arcus":
      return syncArcus(credentials);
    case "ondo_perps":
      return syncOndoPerps(credentials);
    case "entropy":
      return syncEntropy(credentials);
  }
}

function redactProviderCredentials(message: string, credentials: ProviderCredentials): string {
  let result = message;
  for (const value of [credentials.apiKey, credentials.secretKey, credentials.passphrase, binanceFuturesRelay()?.token]) {
    if (typeof value === "string" && value.trim().length >= 4) {
      result = result.split(value.trim()).join("[redacted]");
    }
  }
  return result;
}

export async function syncProvider(provider: Provider, credentials: ProviderCredentials): Promise<ProviderSnapshot> {
  try {
    const snapshot = await readProvider(provider, credentials);
    return { ...snapshot, warnings: snapshot.warnings.map(warning => redactProviderCredentials(warning, credentials)) };
  } catch (error) {
    if (error instanceof ProviderError) {
      throw new ProviderError(redactProviderCredentials(error.message, credentials), error.status, error.code);
    }
    throw new ProviderError("거래소 응답 처리에 실패했습니다.");
  }
}

export function publicCredentialSummary(
  provider: Provider,
  credentials: ProviderCredentials,
): string {
  if (provider === "entropy") {
    const address = credentials.entropyAddress?.trim() ?? "";
    return address ? `${address.slice(0, 6)}…${address.slice(-4)} · Hyperliquid` : PROVIDER_META[provider].detail;
  }
  if (provider === "ondo_perps") {
    const address = credentials.ondoAddress?.trim() ?? "";
    return address ? `${address.slice(0, 6)}…${address.slice(-4)} · 1702 EVM` : PROVIDER_META[provider].detail;
  }
  if (provider === "arcus") {
    const address = credentials.arcusAddress?.trim() ?? "";
    return address ? `${address.slice(0, 6)}…${address.slice(-4)} · #${credentials.arcusAccountIndex ?? 0}` : PROVIDER_META[provider].detail;
  }
  if (provider === "okx_wallet") {
    const entries = credentials.walletEntries ?? [];
    const addresses = Array.from(
      new Set(entries.map((entry) => entry.address?.trim() ?? "").filter(Boolean)),
    );
    const visible = addresses.slice(0, 4).map((address) =>
      address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address,
    );
    const chains = new Set(entries.flatMap((entry) => entry.chains ?? [])).size;
    return `${visible.join(", ")}${addresses.length > 4 ? ` +${addresses.length - 4}` : ""} · ${chains} chains`;
  }
  const key = credentials.apiKey?.trim() ?? "";
  return key ? `API •••• ${key.slice(-4)}` : PROVIDER_META[provider].detail;
}
