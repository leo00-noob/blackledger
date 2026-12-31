import { createHash } from "node:crypto";
import { isIP } from "node:net";

import { getDbClient } from "@/db";
import { AUTH_BOOTSTRAP_STATEMENTS } from "@/db/auth-bootstrap";

export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_WINDOW_SECONDS = 15 * 60;
export const SESSION_MAX_AGE = 7 * 24 * 60 * 60;
export const SESSION_IDLE_SECONDS = 24 * 60 * 60;
const SESSION_TOUCH_SECONDS = 5 * 60;

let ready: Promise<void> | null = null;

async function authDb() {
  const client = getDbClient();
  if (!ready) {
    ready = client.batch(AUTH_BOOTSTRAP_STATEMENTS, "write")
      .then(() => undefined)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  await ready;
  return client;
}

export function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function loginClientKey(request: Request): string {
  // Vercel supplies this header; do not fall back to user-controlled X-Forwarded-For.
  // Local/non-platform requests and invalid headers share a conservative bucket.
  const ip = process.env.VERCEL === "1"
    ? request.headers.get("x-vercel-forwarded-for")?.trim() ?? ""
    : "";
  const family = isIP(ip);
  // Canonicalize IPv6 textual representations. Rate-limit the /64, not each host.
  let network = family === 4 ? ip : "unknown";
  if (family === 6) {
    const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    const [left, right] = canonical.split("::");
    const prefix = left ? left.split(":") : [];
    const suffix = right ? right.split(":") : [];
    const full = right === undefined ? prefix : [...prefix, ...Array(8 - prefix.length - suffix.length).fill("0"), ...suffix];
    // IPv4-mapped IPv6 should share the IPv4 bucket.
    network = full.slice(0, 5).every((part) => parseInt(part, 16) === 0) && full[5] === "ffff"
      ? [parseInt(full[6], 16) >> 8, parseInt(full[6], 16) & 255, parseInt(full[7], 16) >> 8, parseInt(full[7], 16) & 255].join(".")
      : full.slice(0, 4).join(":") + "::/64";
  }
  return hash(`login-client:${network}`);
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Reserve BEFORE checking the password; the atomic write makes concurrent
// requests across serverless instances respect the same durable limit.
export async function reserveLoginAttempt(request: Request, now = nowSeconds()): Promise<boolean> {
  const db = await authDb();
  const [, result] = await db.batch([
    { sql: "DELETE FROM auth_login_limits WHERE window_ends_at <= ?", args: [now] },
    {
      sql: `INSERT INTO auth_login_limits (client_key, attempts, window_ends_at)
        VALUES (?, 1, ?)
        ON CONFLICT (client_key) DO UPDATE SET attempts = attempts + 1
        WHERE attempts < ?
        RETURNING attempts`,
      args: [loginClientKey(request), now + LOGIN_WINDOW_SECONDS, LOGIN_MAX_ATTEMPTS],
    },
  ], "write");
  return result.rows.length === 1;
}

export async function insertSession(tokenHash: string, passwordTag: string, now = nowSeconds()) {
  const db = await authDb();
  await db.batch([
    { sql: "DELETE FROM auth_sessions WHERE expires_at <= ? OR last_seen_at <= ?", args: [now, now - SESSION_IDLE_SECONDS] },
    { sql: "INSERT INTO auth_sessions (token_hash, password_tag, expires_at, last_seen_at) VALUES (?, ?, ?, ?)",
      args: [tokenHash, passwordTag, now + SESSION_MAX_AGE, now] },
  ], "write");
}

export async function readSession(tokenHash: string, now = nowSeconds()) {
  const db = await authDb();
  const result = await db.execute({
    sql: "SELECT password_tag, last_seen_at FROM auth_sessions WHERE token_hash = ? AND expires_at > ? AND last_seen_at > ?",
    args: [tokenHash, now, now - SESSION_IDLE_SECONDS],
  });
  const row = result.rows[0];
  if (typeof row?.password_tag !== "string" || typeof row?.last_seen_at !== "number") return null;
  return { passwordTag: row.password_tag, lastSeenAt: row.last_seen_at };
}

export async function touchSession(tokenHash: string, lastSeenAt: number, now = nowSeconds()): Promise<boolean> {
  if (now - lastSeenAt < SESSION_TOUCH_SECONDS) return true;
  const db = await authDb();
  const result = await db.execute({
    sql: "UPDATE auth_sessions SET last_seen_at = MAX(last_seen_at, ?) WHERE token_hash = ? AND expires_at > ? AND last_seen_at > ?",
    args: [now, tokenHash, now, now - SESSION_IDLE_SECONDS],
  });
  return result.rowsAffected === 1;
}

export async function deleteSession(tokenHash: string) {
  const db = await authDb();
  await db.execute({ sql: "DELETE FROM auth_sessions WHERE token_hash = ?", args: [tokenHash] });
}
