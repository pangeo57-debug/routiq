-- How a session was opened: 'password', 'passkey' (Face ID / fingerprint) or
-- 'reset'. The admin's tools (the user list, reset codes that open any
-- account) work only from a Face ID session: a stolen admin password alone
-- opens nothing. Older sessions have no value and count as 'password'.
ALTER TABLE sessions ADD COLUMN method TEXT;
