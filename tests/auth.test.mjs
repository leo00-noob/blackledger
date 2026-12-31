import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "blackledger-auth-"));
process.env.TURSO_DATABASE_URL = `file:${join(directory, "auth.db")}`;
delete process.env.TURSO_AUTH_TOKEN;
process.env.DASHBOARD_PASSWORD = "correct horse";
delete process.env.CREDENTIAL_ENCRYPTION_KEY;
process.env.VERCEL = "1";

const auth = await import("@/lib/server/auth.ts");
const store = await import("@/lib/server/auth-store.ts");
const login = await import("../app/api/login/route.ts");
const { getDbClient } = await import("@/db/index.ts");
const now = () => Math.floor(Date.now() / 1000);
const cookies = token => `${auth.SESSION_COOKIE}=${token}`;
const req = (password, ip = "192.0.2.1", extra = {}) => new Request("https://example.test/api/login", {
  method: "POST", body: JSON.stringify({ password }),
  headers: { "content-type": "application/json", "x-vercel-forwarded-for": ip, ...extra },
});
const logout = (token, extra = {}) => new Request("https://example.test/api/login", {
  method: "DELETE", headers: { cookie: cookies(token), ...extra },
});
const tokenOf = response => response.headers.get("set-cookie").split(";")[0].split("=")[1];

test.after(() => {
  getDbClient().close();
  rmSync(directory, { recursive: true, force: true });
});

test("login accepts configured password without the credential encryption key", async () => {
  assert.equal(await auth.passwordMatches("correct horse"), true);
  assert.equal(await auth.passwordMatches("wrong"), false);
  assert.equal(await auth.passwordMatches(""), false);
});

test("no credential, malformed cookie, or legacy cookie cannot authenticate", async () => {
  assert.equal(await auth.getApiUser(new Request("http://x/")), null);
  for (const token of ["nope", "%", "a".repeat(64)]) {
    assert.equal(await auth.getApiUser(new Request("http://x/", { headers: { cookie: cookies(token) } })), null);
  }
});

test("successful login returns a secure unique token and only auth tables are created", async () => {
  const response = await login.POST(req("correct horse"));
  assert.equal(response.status, 200);
  const header = response.headers.get("set-cookie");
  const token = tokenOf(response);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=604800"]) assert.ok(header.includes(flag));
  assert.equal(response.headers.get("cache-control"), "no-store");
  const other = tokenOf(await login.POST(req("correct horse")));
  assert.notEqual(token, other);
  assert.deepEqual(await auth.getApiUser(new Request("http://x/", { headers: { cookie: `a=1; ${cookies(token)}` } })), { id: "owner", email: null });
  const rows = await getDbClient().execute("SELECT * FROM auth_sessions");
  assert.ok(rows.rows.some(row => row.token_hash === store.hash(token)));
  assert.ok(!JSON.stringify(rows.rows).includes(token));
  assert.ok(!JSON.stringify(rows.rows).includes("correct horse"));
  const tables = await getDbClient().execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
  assert.deepEqual(tables.rows.map(row => row.name), ["auth_login_limits", "auth_sessions"]);
});

test("credential encryption key changes do not change independent session validity", async () => {
  const token = await auth.createSession();
  process.env.CREDENTIAL_ENCRYPTION_KEY = "new-test-key";
  assert.equal(await auth.isValidSession(token), true);
  delete process.env.CREDENTIAL_ENCRYPTION_KEY;
});

test("changing password invalidates and revokes old session", async () => {
  const token = await auth.createSession();
  process.env.DASHBOARD_PASSWORD = "new password";
  try { assert.equal(await auth.isValidSession(token), false); }
  finally { process.env.DASHBOARD_PASSWORD = "correct horse"; }
  assert.equal(await auth.isValidSession(token), false);
});

test("server-side absolute expiry and idle expiry reject copied cookies", async () => {
  const expired = await auth.createSession();
  const idle = await auth.createSession();
  await getDbClient().execute({ sql: "UPDATE auth_sessions SET expires_at=? WHERE token_hash=?", args: [now(), store.hash(expired)] });
  await getDbClient().execute({ sql: "UPDATE auth_sessions SET last_seen_at=? WHERE token_hash=?", args: [now() - store.SESSION_IDLE_SECONDS, store.hash(idle)] });
  assert.equal(await auth.isValidSession(expired), false);
  assert.equal(await auth.isValidSession(idle), false);
});

test("activity refreshes idle time without extending absolute expiration", async () => {
  const token = await auth.createSession();
  const expiry = now() + 1234;
  const old = now() - 600;
  await getDbClient().execute({ sql: "UPDATE auth_sessions SET expires_at=?, last_seen_at=? WHERE token_hash=?", args: [expiry, old, store.hash(token)] });
  assert.equal(await auth.isValidSession(token), true);
  const { rows: [row] } = await getDbClient().execute({ sql: "SELECT expires_at,last_seen_at FROM auth_sessions WHERE token_hash=?", args: [store.hash(token)] });
  assert.equal(row.expires_at, expiry);
  assert.ok(row.last_seen_at > old);
});

test("logout revokes server token, clears cookie, and is idempotent", async () => {
  const token = await auth.createSession();
  const response = await login.DELETE(logout(token));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await auth.isValidSession(token), false);
  assert.equal((await login.DELETE(logout(token))).status, 200);
});

test("successful reauthentication revokes prior browser token", async () => {
  const old = await auth.createSession();
  const response = await login.POST(req("correct horse", "192.0.2.10", { cookie: cookies(old) }));
  assert.equal(response.status, 200);
  assert.equal(await auth.isValidSession(old), false);
  assert.equal(await auth.isValidSession(tokenOf(response)), true);
});

test("rate limiter enforces five concurrent attempts, ignores spoofed forwarding and resets after expiry", async () => {
  const ip = "192.0.2.20";
  const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => login.POST(req("wrong", ip, { "x-forwarded-for": `203.0.113.${i + 1}` }))));
  assert.equal(responses.filter(r => r.status === 401).length, 5);
  assert.equal(responses.filter(r => r.status === 429).length, 5);
  for (const response of responses.filter(r => r.status === 429)) {
    assert.equal(response.headers.get("retry-after"), "900");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
  }
  assert.equal((await login.POST(req("correct horse", ip))).status, 429);
  assert.equal((await login.POST(req("correct horse", "192.0.2.21"))).status, 200);
  await getDbClient().execute({ sql: "UPDATE auth_login_limits SET window_ends_at=? WHERE client_key=?", args: [now(), store.hash(`login-client:${ip}`)] });
  assert.equal((await login.POST(req("correct horse", ip))).status, 200);
});

test("IPv6 /64 shares a rate bucket despite different addresses", async () => {
  for (let i = 1; i <= 5; i++) assert.equal((await login.POST(req("wrong", `2001:db8:1234:5678::${i}`))).status, 401);
  assert.equal((await login.POST(req("wrong", "2001:0db8:1234:5678:beef:0:0:1"))).status, 429);
  assert.equal((await login.POST(req("wrong", "2001:db8:1234:5679::1"))).status, 401);
});

test("non-Vercel caller cannot select arbitrary rate buckets via headers", async () => {
  process.env.VERCEL = "";
  try {
    for (let i = 1; i <= 5; i++) assert.equal((await login.POST(req("wrong", `198.51.100.${i}`))).status, 401);
    assert.equal((await login.POST(req("wrong", "198.51.100.9"))).status, 429);
  } finally { process.env.VERCEL = "1"; }
});

test("cross-origin login/logout are rejected and valid session survives the attempt", async () => {
  const token = await auth.createSession();
  assert.equal((await login.POST(req("correct horse", "192.0.2.30", { origin: "https://evil.test" }))).status, 403);
  assert.equal((await login.DELETE(logout(token, { origin: "https://evil.test" }))).status, 403);
  assert.equal((await login.DELETE(logout(token, { "sec-fetch-site": "cross-site" }))).status, 403);
  assert.equal(await auth.isValidSession(token), true);
  assert.equal((await login.POST(req("correct horse", "192.0.2.31", { origin: "https://example.test" }))).status, 200);
  const aliased = await login.POST(new Request("http://localhost:3000/api/login", {
    method: "POST", body: JSON.stringify({ password: "correct horse" }),
    headers: { "content-type": "application/json", host: "blackledger.example", origin: "https://blackledger.example", "x-vercel-forwarded-for": "192.0.2.32" },
  }));
  assert.equal(aliased.status, 200);
});

test("malformed / oversized or non-JSON body fails safely without a cookie", async () => {
  for (const body of ["null", "{", JSON.stringify({ password: 1 }), JSON.stringify({ password: "x".repeat(9000) })]) {
    const response = await login.POST(new Request("https://example.test/api/login", { method: "POST", body, headers: { "content-type": "application/json", "x-vercel-forwarded-for": "192.0.2.40" } }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal((await login.POST(req("correct horse", "192.0.2.40", { "content-type": "text/plain" }))).status, 401);
});

test("unauthorized response cannot be cached", () => {
  const response = auth.unauthorized();
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("auth store failure denies access and login/logout return 503", async () => {
  const token = await auth.createSession();
  getDbClient().close();
  assert.equal(await auth.isValidSession(token), false);
  const loginResponse = await login.POST(req("correct horse", "192.0.2.50"));
  assert.equal(loginResponse.status, 503);
  assert.equal(loginResponse.headers.get("set-cookie"), null);
  const logoutResponse = await login.DELETE(logout(token));
  assert.equal(logoutResponse.status, 503);
  assert.equal(logoutResponse.headers.get("set-cookie"), null);
});
