-- Accounts: one row per person, with their data encrypted at rest.
--
-- The data is encrypted by the Worker with a key that lives only in the
-- Worker's secrets (DATA_KEY), one derived key per person. Whoever gets the
-- database alone reads nothing. The Worker can decrypt it, which is what lets
-- a forgotten password be reset by the owner instead of losing everything —
-- the owner's choice, 2026-12-15.
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,          -- random
  email         TEXT NOT NULL UNIQUE,      -- lower-case
  salt          TEXT NOT NULL,             -- random, per person
  pw_hash       TEXT NOT NULL,             -- HMAC of the device-side password hash
  created_at    INTEGER NOT NULL,
  seen_at       INTEGER NOT NULL,          -- last login or save; retention runs on it
  data          TEXT,                      -- base64 AES-GCM ciphertext of the gzipped data
  data_iv       TEXT,
  data_key_v    INTEGER NOT NULL DEFAULT 1,
  data_version  INTEGER NOT NULL DEFAULT 0,
  data_updated  INTEGER,
  data_device   TEXT,
  bytes         INTEGER NOT NULL DEFAULT 0,
  reset_hash    TEXT,                      -- a one-time code the owner gave, hashed
  reset_expires INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,            -- SHA-256 of the token; the token itself is never stored
  user_id     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS users_seen ON users(seen_at);
