const REQUEST_TIMEOUT_MS = 12_000;

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status = 502,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export async function fetchJson<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...init,
      // Private signed responses must never be cached or redirected to a
      // different host. Callers own any explicitly configured failover.
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    const raw = await response.text();
    let parsed: unknown;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const record = parsed as Record<string, unknown> | null;
      const nested = record?.error as Record<string, unknown> | undefined;
      const detail =
        record?.msg ??
        record?.message ??
        (typeof record?.error === "string" ? record.error : undefined) ??
        nested?.message ??
        nested?.name ??
        `HTTP ${response.status}`;
      throw new ProviderError(
        String(detail),
        response.status,
        record?.code == null ? undefined : String(record.code),
      );
    }
    if (parsed === null) {
      throw new ProviderError("거래소가 비어 있거나 올바르지 않은 JSON 응답을 반환했습니다.");
    }
    return parsed as T;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ProviderError("거래소 응답 시간이 초과되었습니다.", 504);
    }
    // Network exception messages can contain signed URLs or request details.
    throw new ProviderError("거래소 네트워크 연결에 실패했습니다.");
  } finally {
    clearTimeout(timeout);
  }
}

export function finiteNumber(value: unknown): number | null {
  if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function requiredNumber(value: unknown, field: string): number {
  const parsed = finiteNumber(value);
  if (parsed === null) throw new ProviderError(`거래소 응답의 ${field} 값을 확인할 수 없습니다.`);
  return parsed;
}

export function requiredArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new ProviderError(`거래소 응답의 ${field} 목록을 확인할 수 없습니다.`);
  return value;
}

export function numberValue(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function positive(value: unknown): number {
  return Math.max(0, numberValue(value));
}

export function cleanProviderError(error: unknown): string {
  const raw = error instanceof Error ? error.message : "연결에 실패했습니다.";
  return raw.replace(/[\r\n\t]+/g, " ").slice(0, 240);
}

