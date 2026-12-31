/** Compute the period return from two cumulative percentage returns. */
export function periodReturnPct(startPct: number, endPct: number): number | null {
  if (!Number.isFinite(startPct) || !Number.isFinite(endPct)) return null;
  const startFactor = 1 + startPct / 100;
  const endFactor = 1 + endPct / 100;
  if (startFactor <= 0 || endFactor < 0) return null;
  return (endFactor / startFactor - 1) * 100;
}
