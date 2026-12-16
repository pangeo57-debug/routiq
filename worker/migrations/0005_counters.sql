-- Counters for the limits (tries per 15 minutes, lookups per minute and day,
-- paid services per day and month). They lived in KV, which allows 1,000
-- writes a day on the free plan: about 430 requests a day for everyone
-- together, after which every request failed. Here one counter is one row
-- write (100,000 a day free), and the increment is atomic.
CREATE TABLE IF NOT EXISTS counters (
  k    TEXT PRIMARY KEY,
  n    INTEGER NOT NULL,
  exp  INTEGER NOT NULL          -- ms; after this the counter starts again
);
CREATE INDEX IF NOT EXISTS counters_exp ON counters(exp);
