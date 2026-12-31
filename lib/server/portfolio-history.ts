// Keep portfolio valuation independent of chart sampling. Only scalar snapshot
// columns belong here; the full holdings payload is needed for current accounts.
export type HistoryRow = {
  id: string;
  connectionId: string;
  syncedAt: string;
  accountNetUsd: number;
  externalFlowUsd: number;
};
type Point = { at: string; valueUsd: number; flowUsd: number; returnPct: number | null };

export const HISTORY_LIMIT = 10_000;
const DAY = 86_400_000;

function finiteReturn(start: number, end: number, flow: number) {
  if (!(start > 0) || end < 0 || ![start, end, flow].every(Number.isFinite)) return null;
  const factor = (end - flow) / start;
  return Number.isFinite(factor) && factor >= 0 ? factor : null;
}

function between(points: Point[], start: number, end: number) {
  if (start < 0 || start >= end) return null;
  let factor = 1;
  for (let i = start + 1; i <= end; i++) {
    const current = points[i];
    const step = finiteReturn(points[i - 1].valueUsd, current.valueUsd, current.flowUsd);
    if (step == null) return null;
    factor *= step;
    if (!Number.isFinite(factor)) return null;
  }
  return (factor - 1) * 100;
}

export function buildPortfolioHistory(
  rows: readonly HistoryRow[],
  seeds: readonly HistoryRow[],
  truncated: boolean,
  fxKrw: number,
  now = Date.now(),
) {
  // Seeds supply the last known value for dormant accounts at the cap boundary.
  const values = new Map(seeds.map(row => [row.connectionId, row.accountNetUsd]));
  let total = [...values.values()].reduce((sum, value) => sum + value, 0);
  const points: Point[] = [];
  // Callers provide increasing (syncedAt,id) order. Exact-timestamp observations
  // are one valuation event; don't compound arbitrary ordering within that event.
  for (let i = 0; i < rows.length;) {
    const at = rows[i].syncedAt;
    let flow = 0;
    do {
      const row = rows[i++];
      total += row.accountNetUsd - (values.get(row.connectionId) ?? 0);
      values.set(row.connectionId, row.accountNetUsd);
      flow += row.externalFlowUsd;
    } while (i < rows.length && rows[i].syncedAt === at);
    const previous = points.at(-1);
    const step = previous ? finiteReturn(previous.valueUsd, total, flow) : null;
    const cumulative = !previous ? (total > 0 ? 0 : null)
      : previous.returnPct != null && step != null
        ? ((1 + previous.returnPct / 100) * step - 1) * 100 : null;
    points.push({ at, valueUsd: total, flowUsd: flow,
      returnPct: cumulative != null && Number.isFinite(cumulative) ? cumulative : null });
  }
  const end = points.length - 1;
  function period(days: number) {
    const cutoff = now - days * DAY;
    // Never substitute the first available observation for a missing baseline.
    // Avoid calling a distant or stale observation a precise period return.
    // Permit at most 25% of a period (max 7 days) of baseline lag and
    // 25% (max 1 day) of endpoint lag. The UI labels this an estimate.
    if (end < 1 || Date.parse(points[end].at) <= cutoff ||
        now - Date.parse(points[end].at) > Math.min(days / 4, 1) * DAY) return null;
    let start = end - 1;
    while (start >= 0 && Date.parse(points[start].at) > cutoff) start--;
    if (start < 0 || cutoff - Date.parse(points[start].at) > Math.min(days / 4, 7) * DAY) return null;
    const percent = between(points, start, end);
    if (percent == null) return null;
    const flow = points.slice(start + 1).reduce((sum, point) => sum + point.flowUsd, 0);
    return { percent, amount: (points[end].valueUsd - points[start].valueUsd - flow) * fxKrw };
  }

  // Sample each time range separately, retaining its boundary and most recent
  // observation. Sum every omitted flow into the next displayed point.
  const boundaries = [365, 90, 30, 7, 1].map(days => now - days * DAY);
  const groups: Point[][] = Array.from({length: 6}, () => []);
  for (const point of points) {
    let bucket = 0;
    while (bucket < boundaries.length && Date.parse(point.at) >= boundaries[bucket]) bucket++;
    groups[bucket].push(point);
  }
  const chart: Point[] = [];
  for (const group of groups) {
    const keep = Math.min(100, group.length);
    const indexes = new Set(Array.from({length: keep}, (_, i) =>
      keep === 1 ? 0 : Math.round(i * (group.length - 1) / (keep - 1))));
    let flow = 0;
    for (let i = 0; i < group.length; i++) {
      flow += group[i].flowUsd;
      if (indexes.has(i)) {
        chart.push({...group[i], flowUsd: flow});
        flow = 0;
      }
    }
  }
  const day = period(1);
  return {
    history: chart.map(point => ({
      at: point.at, valueKrw: point.valueUsd * fxKrw,
      externalFlowKrw: point.flowUsd * fxKrw,
      returnPct: truncated ? null : point.returnPct,
    })),
    historyMeta: {
      truncated, observationCount: points.length, sampledCount: chart.length,
      from: points[0]?.at ?? null, to: points.at(-1)?.at ?? null,
    },
    dayChange: day,
    returns: {
      day: day?.percent ?? null, week: period(7)?.percent ?? null,
      month: period(30)?.percent ?? null, quarter: period(90)?.percent ?? null,
      year: period(365)?.percent ?? null,
      all: truncated ? null : between(points, 0, end),
    },
  };
}
