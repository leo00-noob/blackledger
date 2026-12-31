// Fixed, aggregate event schema. Never pass Error objects, URLs, request
// headers, account identifiers, asset values, provider payloads or secrets.
export type OperationalEvent =
  | "portfolio_read_failed" | "portfolio_read_slow"
  | "connections_read_failed" | "connections_write_failed"
  | "provider_sync_failed" | "cost_basis_write_failed"
  | "auth_validation_unavailable" | "login_unavailable" | "logout_unavailable"
  | "fx_fallback";

const events: ReadonlySet<string> = new Set<OperationalEvent>([
  "portfolio_read_failed", "portfolio_read_slow", "connections_read_failed",
  "connections_write_failed", "provider_sync_failed", "cost_basis_write_failed",
  "auth_validation_unavailable", "login_unavailable", "logout_unavailable", "fx_fallback",
]);

export function operationalEvent(event: OperationalEvent, status: number, elapsedMs?: number) {
  if (!events.has(event)) return;
  const normalizedStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 500;
  const record = {
    component: "blackledger", event, status: normalizedStatus,
    ...(typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0
      ? {elapsedMs: Math.min(600_000, Math.round(elapsedMs))} : {}),
  };
  const serialized = JSON.stringify(record);
  if (normalizedStatus >= 500) console.error(serialized);
  else console.warn(serialized);
}
