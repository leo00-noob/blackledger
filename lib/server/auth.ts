import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { operationalEvent } from "@/lib/server/operational-events";
import { deleteSession, hash, insertSession, readSession, SESSION_MAX_AGE, touchSession } from "@/lib/server/auth-store";

// Opaque, independent 256-bit session tokens; only a hash is persisted.
// The credential-encryption key is never used by the login/session system.
export type ApiUser = {
  id: string;
  email: string | null;
};

export const SESSION_COOKIE = "bl_session";
const OWNER_ID = "owner";

function dashboardPassword(): string {
  const password = process.env.DASHBOARD_PASSWORD?.trim();
  if (!password) throw new Error("Dashboard password is not configured");
  return password;
}

function validToken(token: string | null | undefined): token is string {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
}

function passwordTag(token: string): string {
  // A database-only leak cannot use this tag to guess the password without
  // also possessing the original random session token.
  return createHmac("sha256", token).update("blackledger-session-password:v1\0").update(dashboardPassword()).digest("hex");
}

export async function createSession(): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await insertSession(hash(token), passwordTag(token));
  return token;
}

export async function passwordMatches(candidate: string): Promise<boolean> {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(dashboardPassword()), digest(candidate));
}

export function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function isValidSession(token: string | null | undefined): Promise<boolean> {
  if (!validToken(token)) return false;
  try {
    const tokenHash = hash(token);
    const session = await readSession(tokenHash);
    if (!session || !/^[a-f0-9]{64}$/.test(session.passwordTag)) return false;
    if (!timingSafeEqual(Buffer.from(session.passwordTag, "hex"), Buffer.from(passwordTag(token), "hex"))) {
      await deleteSession(tokenHash);
      return false;
    }
    return await touchSession(tokenHash, session.lastSeenAt);
  } catch {
    // Auth DB/config failures never grant access.
    operationalEvent("auth_validation_unavailable", 503);
    return false;
  }
}

export async function revokeSession(token: string | null | undefined) {
  if (validToken(token)) await deleteSession(hash(token));
}

export async function getApiUser(request: Request): Promise<ApiUser | null> {
  const token = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  return (await isValidSession(token)) ? { id: OWNER_ID, email: null } : null;
}

export function sessionCookie(token: string, maxAge = SESSION_MAX_AGE): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

export function unauthorized() {
  return Response.json(
    { error: "로그인이 필요합니다." },
    { status: 401, headers: { "Cache-Control": "no-store" } },
  );
}
