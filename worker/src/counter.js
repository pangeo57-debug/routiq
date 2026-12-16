/**
 * One counter for every limit: add one and get the new count, atomically.
 *
 * In D1 when the Worker has a database (one row write per call, and two
 * requests at the same moment cannot both read the old value). Without one,
 * in KV as before (a read and a write, slightly loose under bursts), which is
 * what the tests of the geocoding proxy run against.
 *
 * A window is part of the key (".../minute 2914..."), and `ttlSec` says how
 * long the row is kept; the daily run deletes rows past it.
 */
export function store(env) {
  if (env.DB) return 'd1';
  if (env.RATE) return 'kv';
  return null;
}

export async function hit(env, key, ttlSec, now = Date.now()) {
  if (env.DB) {
    const exp = now + ttlSec * 1000;
    const row = await env.DB.prepare(
      `INSERT INTO counters (k, n, exp) VALUES (?, 1, ?)
       ON CONFLICT (k) DO UPDATE SET n = CASE WHEN counters.exp < ? THEN 1 ELSE counters.n + 1 END,
                                     exp = CASE WHEN counters.exp < ? THEN excluded.exp ELSE counters.exp END
       RETURNING n`).bind(key, exp, now, now).first();
    return Number(row && row.n) || 1;
  }
  const n = (Number(await env.RATE.get(key)) || 0) + 1;
  await env.RATE.put(key, String(n), { expirationTtl: Math.max(60, ttlSec) });
  return n;
}

/** The daily run: rows whose window is over. */
export async function purge(db, now) {
  const r = await db.prepare('DELETE FROM counters WHERE exp < ?').bind(now).run();
  return (r && r.meta && r.meta.changes) || 0;
}
