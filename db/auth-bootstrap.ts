// Only auth tables are initialized during login; never touch asset tables here.
export const AUTH_BOOTSTRAP_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash text PRIMARY KEY NOT NULL,
    password_tag text NOT NULL,
    expires_at integer NOT NULL,
    last_seen_at integer NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx ON auth_sessions (expires_at)`,
  `CREATE TABLE IF NOT EXISTS auth_login_limits (
    client_key text PRIMARY KEY NOT NULL,
    attempts integer NOT NULL,
    window_ends_at integer NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS auth_login_limits_expiry_idx ON auth_login_limits (window_ends_at)`,
];
