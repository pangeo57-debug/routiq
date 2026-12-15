-- Face ID / fingerprint log-in (passkeys), single-use challenges, and trusted
-- devices. A device that logged in before keeps its own allowance of tries, so
-- someone who knows the email cannot lock its owner out from other addresses.
CREATE TABLE IF NOT EXISTS passkeys (
  id          TEXT PRIMARY KEY,            -- the credential id, base64url
  user_id     TEXT NOT NULL,
  public_key  TEXT NOT NULL,               -- SPKI, base64
  alg         INTEGER NOT NULL,            -- COSE: -7 ES256, -257 RS256, -8 Ed25519
  rp_id       TEXT NOT NULL,               -- the site it was made on
  sign_count  INTEGER NOT NULL DEFAULT 0,
  label       TEXT,
  created_at  INTEGER NOT NULL,
  used_at     INTEGER
);
CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user_id);
CREATE TABLE IF NOT EXISTS challenges (
  id          TEXT PRIMARY KEY,            -- the challenge itself, base64url; used once
  user_id     TEXT,
  purpose     TEXT NOT NULL,               -- 'reg' or 'login'
  expires_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  token_hash  TEXT PRIMARY KEY,            -- SHA-256 of a random token the device keeps
  user_id     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS devices_user ON devices(user_id);
