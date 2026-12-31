import {
  createSession,
  passwordMatches,
  readCookie,
  revokeSession,
  SESSION_COOKIE,
  sessionCookie,
} from "@/lib/server/auth";
import { LOGIN_WINDOW_SECONDS, reserveLoginAttempt } from "@/lib/server/auth-store";

export const dynamic = "force-dynamic";

function reply(body: object, status = 200, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

function sameOrigin(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true; // Non-browser clients; cookie still requires authentication.
  // Next can normalize request.url to localhost or a deployment hostname.
  // Use the incoming Host (browsers cannot override it) with the platform scheme.
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  const protocol = process.env.VERCEL === "1" ? "https:" : url.protocol;
  return origin === `${protocol}//${host}`;
}

// Bound the body even when Content-Length is missing (e.g. chunked requests).
async function loginPassword(request: Request): Promise<string> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return "";
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) {
        void reader.cancel().catch(() => {});
        return "";
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || !("password" in parsed)) return "";
    return typeof parsed.password === "string" ? parsed.password : "";
  } catch {
    return "";
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return reply({ error: "허용되지 않은 요청입니다." }, 403);
  try {
    if (!(await reserveLoginAttempt(request))) {
      return reply({ error: "로그인 시도 횟수가 초과되었습니다. 15분 후 다시 시도해 주세요." },
        429, { "Retry-After": String(LOGIN_WINDOW_SECONDS) });
    }
    const password = await loginPassword(request);
    if (!password || !(await passwordMatches(password))) {
      return reply({ error: "비밀번호가 올바르지 않습니다." }, 401);
    }

    // Reauthentication replaces/revokes the current browser session.
    await revokeSession(readCookie(request.headers.get("cookie"), SESSION_COOKIE));
    const token = await createSession();
    return reply({ ok: true }, 200, { "Set-Cookie": sessionCookie(token) });
  } catch {
    console.error("Login authentication store unavailable");
    return reply({ error: "로그인 서비스를 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도해 주세요." }, 503);
  }
}

export async function DELETE(request: Request) {
  if (!sameOrigin(request)) return reply({ error: "허용되지 않은 요청입니다." }, 403);
  try {
    await revokeSession(readCookie(request.headers.get("cookie"), SESSION_COOKIE));
    return reply({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
  } catch {
    console.error("Logout authentication store unavailable");
    return reply({ error: "로그아웃에 실패했습니다. 다시 시도해 주세요." }, 503);
  }
}
