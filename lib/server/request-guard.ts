import { ProviderError } from "@/lib/server/http";

export function sameOrigin(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true; // Authenticated non-browser clients.
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  const protocol = process.env.VERCEL === "1" ? "https:" : url.protocol;
  return origin === `${protocol}//${host}`;
}

export function requireSameOrigin(request: Request) {
  if (!sameOrigin(request)) throw new ProviderError("허용되지 않은 요청입니다.", 403);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Enforce a bound on bytes actually consumed, including chunked bodies.
export async function readJsonObject(request: Request, maxBytes = 64_000): Promise<Record<string, unknown>> {
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") throw new ProviderError("JSON 요청만 지원합니다.", 415);
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new ProviderError("요청이 너무 큽니다.", 413);
  if (!request.body) throw new ProviderError("요청 내용을 확인해 주세요.", 400);
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ProviderError("요청이 너무 큽니다.", 413);
      }
      body += decoder.decode(value, {stream: true});
    }
    const parsed: unknown = JSON.parse(body + decoder.decode());
    if (!isRecord(parsed)) throw new ProviderError("JSON 객체를 입력해 주세요.", 400);
    return parsed;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError("올바른 JSON 요청을 입력해 주세요.", 400);
  } finally {
    reader.releaseLock();
  }
}
