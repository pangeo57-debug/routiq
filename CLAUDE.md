# RoutePal — project memory

Read this first in every new session. It replaces re-reading old conversations.
Longer background lives in `LESSONS.md`, `LAUNCH.md`, `LEGAL_BRIEF.md`,
`PRIVACY.md` (draft), and `test/bench-pvrp.js`.

## What it is
A PWA that plans the week (and the day) of a professional who goes to their
clients: tutors, therapists, trainers, cleaners, technicians. First everyone
fits (availability windows, pairs/groups, merged blocks, locked lessons, fixed
hours at another place), then fewest km + waiting, on real roads.
Greek first; also English, French, German.

## How we work (the owner's rules)
- Two repos, kept **identical**: private `pangeo57-debug/routepal` (remote
  `origin`) and public `pangeo57-debug/routiq` (remote `open`), which serves
  the GitHub Pages link people use.
- Work in the private repo. Then: `npm test` must end with `# fail 0`; check in a
  browser (phone size) when the change is visible; commit; push `origin main`;
  check `open/main` is an ancestor (`git merge-base --is-ancestor open/main HEAD`);
  push `open HEAD:main` and force-push `open HEAD:claude/festive-rubin-zuyfr8`.
- Replies to the owner: Greek, short, with numbers, and say plainly what was and
  was not verified.
- Do not rewrite the algorithm without being asked; measure before changing it.
- Commit trailer as the session instructs. No model names in repo files.

## Never
- Keys (HERE, Google, AI) anywhere but the Worker's secrets. Never in the repo, never in chat.
- The owner's exported data (real clients, addresses) in the repo. It lives only
  in the session's scratchpad, with `hereApiKey` removed.
- An automatic replan that moves times clients were already told. Edits mark the
  week "needs a new plan" only when it no longer holds; the person presses the button.
- Sending messages for the person: WhatsApp/SMS open ready, they tap send.
- Subscriptions/payments before everything else is done (they come last).
- Data about minors beyond what is needed; coded names in any study.

## Code map
- `routiq.html` loads `css/app.css` and `js/*.js`; `tools/assemble.js` rebuilds
  one page for tests and workers (`App._workerSource`).
- `js/scheduler.js` week planner, day solver, measurement (`dayKm`, `measureWeek`),
  `verifySchedule`, `fixedSplit` (fixed hours at another place), `lockSplit` (locks).
- `js/genetic.js` hybrid genetic search after Vidal (HGS): time-warp, two
  populations, PIX + regret-2, relocate/swap/2-opt/2-opt*, concatenation pricing,
  traffic band per departure, home-in-long-gaps.
- `js/dayfill.js` a cancelled lesson for one date and who can take its place.
- `js/notify.js` who must hear new times; parent's phone; send to the next one.
- `js/client-command.js` sentences about clients, and `VoiceCommand` (on-device intents).
- `js/payments.js`, `js/feedback.js` (+ `ErrorLog`), `js/professions.js`, `js/i18n.js` (4 languages;
  keys must exist in all; no "student/lesson" words in el/en messages — use neutral words).
- `worker/` Cloudflare Worker: geocoding proxy, sync (encrypted), optional AI. Not deployed yet.

## The week, in order (optimizeWeek)
backtracking placement (1 s + 0.5 s repair in the normal run) → [≤ 45 lessons: ejection
chains first] → ALNS* → greedy repair (`greedyRepair`, once `saRepair`) → LNS → ejection chains (if someone is missing) →
persistent LNS (skipped ≤ 45 lessons) → clean-ups → refineWeek* → genetic → polish days
(exact for ≤12 stops; 150 ms a day ≤ 45 lessons, else 700) → final fill. The best week so
far is kept after every step (more lessons, then km + 0.5·waiting min, never a new rule broken).
*Weeks of ≤ 45 lessons skip ALNS and refineWeek unless someone is still missing after the
ejection chains (`FAST_ORDER`).
Genetic (since 2026-12-04): budget 0.62 s per appointment (5–45 s); stops after 600
children in a row with nothing better (counted in children, not seconds — a stop on time
cut the owner's week at 0.7 s with 166.5 km instead of ~150).
Measured 2026-12-04: demo sets 20–60 s → 5–11 s, same weeks; owner's week 63 s → 43–50 s,
same km + waiting on average (5 runs); browser, Athens 35: 51 s → 18 s.

## Measured (keep these in mind before "improving")
- Cordeau PVRP: p09 +1.15/+1.28/+1.15% at 60 s genetic; p03 +0.87%; p06 +4.95% (1 run, unexplained).
- Athens weeks (31–32 lessons, OSRM): 277.2 / 180.2 / 294.2 km, everyone placed.
- Owner's real week: ~118–120 km after a mistyped address was fixed (a wrong address
  cost ~32 km — the address warnings exist because of that).
- Genetic pattern move (2026-12-09): on from 75 appointments only (p09 +1.51% → +0.99%); pool of
  days + exact combination: no gain, off. See ALGORITHM.md.
- Genetic ruin-and-recreate + Or-opt runs of 3 (2026-12-11): on from 50 appointments. Athens 80
  (40 clients, 60 appointments, 12 h days), 6 seeds: placed 51.3 → 52.0 on average, km per appointment
  same, waiting 42′ → 36′; p09 +1.74% → +1.18% (3 seeds); no change on weeks with closed days.
  Also tried 2026-12-11, no gain, flags off: SWAP*, islands, ILS, day-pair rebuild, longer genetic.
  Parallel copies: up to 6 on a computer (best of 6 vs 3: −3.1% on Athens 80), 3 on a phone.
- Dictation (2026-12-15): Whisper large-v3-turbo on Greek FLEURS speech, 25 clips: 9.7% word errors (an
  initial prompt: no gain; Deepgram Nova-3 has no Greek). Placing a spoken sentence into the fields, 12
  sentences: Llama 3.3 70B 96%, Mistral Small 3.1 96%, local rules 85%, gpt-oss-120b 54%, Gemma 4 failed.
  So recorded dictation always goes to AI (`AiAssist.on()` is true with `voiceCloud`).
- Tried and removed: SISR as a separate operator (worse; note: SISR-style `stringRemovals` still
  runs inside refineWeek, ≥ 40 lessons only), genetic early stop on small weeks (no km
  gain — but it saves time; it is back since 2026-12-04, counted in children),
  "thorough" mode (same km, 3.5× time), more initial placements (same km, slower).

## Backup, if Claude Code is ever gone
The code is on GitHub (both repos). Branch `archive` (private repo only, never to `open`) holds the
tools and measurements that lived in session scratch folders: demo / benchmark generators, profilers,
browser tests, the memory-LNS experiment, simulations (`archive/README.md`). `archive/laptop/backup.sh`
(Mac/Linux) and `backup.ps1` (Windows) copy both repos with all branches to the owner's computer and keep
dated snapshots; see `archive/laptop/README.md` for scheduling. Not in any repo, by the data rules: the
owner's export, keys, videos.

## Step-by-step mechanics of every pass
See `ALGORITHM.md` (what each step breaks, how it repairs, its judge, its numbers, and the
2026-11-29 "memory LNS" experiment: same week as today on every set — owner: change nothing).
Known oddities there: the passes judge differently (ALNS km only, clean-ups km + waiting);
geoOptimize applies nearest-neighbour without checking km and forgets the last leg home.

## How much it saves (km; what each number compares)
| Test | Before → after | Km |
|---|---|---|
| Owner's real week (corrected 2026-12-09) | the owner's own hand-made plan → app | **−31%** (170 → ~117 km, both Google Maps); on OSRM 179 → 118.6, −34%. The old "133.3 → 116.6, −12.5%" was WRONG: 133.3 was the previous algorithm's plan, not his own |
| Owner's real week, with the lessons that came later fixed (Saturday, two evening lessons) | his hand plan → app; random → app | **−26.5%** (179 → 131.5 km, OSRM; −29% without the fixed Saturday); random 200.6 km (28–31 of 35 lessons) → −44% per lesson |
| Athens demo, half tight / half free clients | random rough placement → app | −9.4% (323 → 292.5) |
| Volos demo, half tight / half free | same | −17.8% (223.7 → 183.8) |
| Athens demo, all tight (1.5–4.5 h windows) | same, km-only rule | −7.5% |
| Volos demo, all tight | same, km-only rule | −2.8% |
| Athens, 4 random weeks, free clients | app's first rough placement → app | −25% to −35% |
| Owner's week | app's first rough placement → app | −30% to −39% |
| Built-in "example" | deliberately bad plan → app | −57% (never quote publicly) |
- Waiting between lessons: about halved or better in every test (e.g. 123′ → 61′, 161′ → 48′).
- With the normal rule (km + 0.5·waiting) tight weeks can end +1–2% km for half the waiting.
- Quality: p09 +1.2% from the best known solution.
- Gains depend on how messy the "before" was, how free the clients are, and the city
  (small city: bigger % — back-and-forth shows; Athens: long distances stay).
- Public claim (owner agreed 2026-12-09; corrected 2026-12-16): "10–35% fewer km than a random plan
  (Athens −9.4%, Volos −17.8%, owner's week −34%; the −25–40% figures compare with the app's OWN first
  placement, not with random — do not quote them as random),
  and 25–40% fewer than a plan made by hand (25–35% measured against the owner, an experienced planner;
  the owner's reasoning 2026-12-16: a typical person makes 190–200 km of his 180), and about half the waiting".
  Only one real person's week is behind the second number (the owner's, a good planner: his plan
  is 24% better per lesson than random and fits all 35 lessons); the Beta's before/after card
  (imported week = "your own schedule") will give the real number. The old "usually 10–20%" is retired.
- Demo data: Athens/Volos, 20 clients, 40 lessons, real streets (OSRM), random house numbers;
  generator kept outside the repo. 40 lessons ≈ 44–46 h teaching, 56–62 h with driving.
- In-app test sets (Settings → Test sets, `demo-sets/`): Athens 35 h (16 clients, 13 with
  fixed days), Athens 40, Volos 40. Loading one puts the person's data aside; one button brings it back.

### Measurements of 2026-11-29 (one run each; app = same code as the live site)
| Against | Set | Km | Per lesson | Other |
|---|---|---|---|---|
| Plain backtracking (the old first placement) | Athens 35 / Athens 40 / Volos 40 / London 40 | normal rule −1.9 / −3.9 / −1.9 / −4.9%; km-only −8.6 / −7.0 / −6.8 / −6.7% | km-only −11 to −14% | backtracking leaves 1–3 lessons out; app places all |
| FCFS person (random message order, first free slot, no geography) | clustered Athens, 5 neighbourhoods, 25 lessons | −26% (normal), −28% (km-only) | −38 / −40% | FCFS left 4 of 25 out; lost time per lesson 33′ → 16′ |
| A careful plan made by hand with the full distance table | Athens 35 | km-only −1.4%; normal rule +5.8% (504 vs 476.5, for 76′ less waiting) | | unrealistic "before": a person plans by eye |
- Owner's reading: a person plans "by eye", between the careful hand plan and FCFS; expected
  saving against a real person's week 20–35%. Measured against a real person so far: only the
  owner's week — his own hand plan, which fits every lesson in its windows: −31% (Google, 170 → 117),
  −34% OSRM, and −26.5% when the lessons that came later (Saturday, Tue/Wed evenings) are fixed
  for both. How the last number was made (kept as a recipe, no client names by the data rules):
  clients from his export; one client's wrong address fixed (placed in the middle of the right
  suburb); one client's two lessons 90 + 120 min, not 2 × 120; one client's 2 × 60 made one 2 h
  lesson; locked: the whole Saturday (4 lessons), one Tue evening lesson 21:30–22:30 and one Wed
  evening lesson 21:00–22:30 (their day ends moved to 22:30); the app with
  `lockSplit`; "random" = each remaining lesson on a random day the client can do, in a random
  order, laid out by `relayoutDay` (20 weeks). A plain backtracking on a shuffled list is NOT random
  (it orders clients itself: identical result every time). The Beta will measure it properly.
- Strict FCFS cannot fit dense weeks: with 3–4 h windows it fragments the day and leaves 3–9 of
  28 out (0 of 30 seeds fit everyone; even at 20 lessons only 1 of 25). Benchmark generator and
  file kept outside the repo (`routepal-bench-generator.js`, seed 5; Gaussian clusters σ 0.6 km:
  Faliro / Ilioupoli / Aigaleo / Kypseli / Papagou, home Koukaki, 14:00–21:30).
- The normal rule (km + 0.5·waiting) trades km for waiting; with km-only the same search finds
  the fewest km. Not changed — owner's decision ("μην αλλάξεις τίποτα").
- Applied 2026-12-16 (was `docs/pending/keep-own-week.patch`): the person's own week is judged after road
  times arrive (with straight-line estimates a 476.5 km own week was judged invalid and a 504 km one replaced
  it), and a kept week skips the final spacing/polish passes; the card says "less time in all". Browser,
  Athens 35, 3 runs in a row: same 451.5 km with and without it. The exact 476.5 → 504 case needs road
  times (OSRM is blocked from the sandbox): not reproduced.
  (The "before" average over the parallel copies — see below — was done separately and is in the app.)

## Accounts (2026-12-15, owner's choice: recovery over "nobody but you")
- `worker/src/account.js` + `migrations/0003_accounts.sql`; app side `js/account.js` (profile sheet).
- Email + password; the device sends only PBKDF2(200k, salt = email); the server HMACs it again with a
  per-person salt and a key from `DATA_KEY`. Data: gzip → AES-256-GCM, key per person (HKDF from
  `DATA_KEY`, a Worker secret), so the server CAN decrypt — that is what lets the owner reset a password.
- Forgotten password: an admin (`ADMIN_EMAILS`, Worker secret) makes a one-time 8-letter code (24 h) in
  the profile sheet → "User accounts"; the person enters it with a new password. Email links need a domain.
- Saves itself 4 s after a change; two devices: version check, the person chooses; demo sets never upload.
- Hidden in the app until `/health` says `accounts: true` (DB + DATA_KEY set).
- Face ID / fingerprint (passkeys, `worker/src/passkey.js`, migration 0004): log in with no email or
  password; this is also how a forgotten password is recovered without the owner. Checked with WebCrypto
  (ES256/RS256/Ed25519), challenge once in 5 min, origin + rpId + "verified" flag. A passkey works only on
  the site it was made on (github.io ≠ the future domain: add it again there).
- Trusted devices: each login gets a device token; a known device has its own 8 tries / 15 min, so
  strangers (even from many stolen IPs) using up the email's tries lock out only new devices. Sign-ups:
  300/day for everyone together. "Log out of all other devices" for a lost phone.
- A session token alone is not enough (2026-12-15 review): changing the password, adding/removing Face ID,
  deleting the account and the admin's reset codes need a login in the last 10 min or the current password
  (same tries as logging in). A reset code also removes all Face ID keys. Otherwise a token from an unlocked
  phone could add the thief's own Face ID and keep the account.
- Admin tools (user list, reset codes) open only from a Face ID session (`sessions.method = 'passkey'`,
  migration 0006), and a reset code only within 10 min of that login; a password or reset session gets 403
  "face id required" and the screen offers Face ID (`Account.reauthPasskey`, same account, data untouched).
  The owner must add Face ID once (profile → Face ID) before using them.
- Limits are counted in D1 (`worker/src/counter.js`, migration 0005), one atomic row write per counter. They
  were in KV: 2.3 KV writes per request against the free plan's 1,000 writes/day = ~430 requests/day for
  everyone, then every request failed (measured 2026-12-16; the account is on the free plan). KV now holds
  only the geocoding cache, best-effort: if KV refuses, lookups go upstream. D1 free: 100,000 row writes/day.
- Per-minute burst per IP (60/min) is counted at the edge by a rate-limiting binding (`EDGE_LIMIT` in
  `worker/wrangler.toml`, 2026-12-16): no D1 write, so a flood does not burn the daily writes; a request
  now costs 1 D1 write (the day counter), not 2. Not testable live from the sandbox: its proxy spreads
  requests over many IPs (289 requests came from 41 IPs, at most 19 each) — as a distributed attack would.
  Against that only a domain + Cloudflare WAF rule / Turnstile helps.
- IP addresses are never stored (2026-12-16): every limit counts under `ipId` = HMAC(key from DATA_KEY, IP),
  24 hex characters, the same all month (the Google monthly allowance needs that). Live after deploy: 0 counters
  with a raw IP (the 51 old ones deleted), 5 hashed.
- Visit statistics (2026-12-16): Cloudflare Web Analytics, site `routepal-app.gmjvbyb6wp-e72.workers.dev`, its
  public token in `ANALYTICS_TOKEN` (js/scheduler.js) and in the landing page. Read: Cloudflare dashboard →
  Analytics & Logs → Web Analytics, or GraphQL `rumPageloadEventsAdaptiveGroups`. App usage (opens, weeks
  planned, km saved): `/a/stats` with `ANALYTICS_KEY`. No cookies; nothing about clients is sent.
- Backup and restore (tested 2026-12-16): `wrangler d1 export routepal-sync --remote --output F.sql` →
  `wrangler d1 create routepal-restore-test` → `wrangler d1 execute routepal-restore-test --remote --file F.sql`
  → same 8 tables, same row counts, same columns → temp DB and file deleted. Cloudflare's own point-in-time
  restore: `wrangler d1 time-travel info routepal-sync` gives a bookmark, `time-travel restore --bookmark=…`
  goes back (it overwrites the live DB — export first). Tested on an almost empty DB (0 users, 51 counters):
  repeat once there are real accounts. An export holds emails and encrypted data: never in the repo.
- No inline handlers (`onclick=` etc.) anywhere, since 2026-12-15: buttons carry data — `data-click="App.method"`
  `data-args="${jsa(...)}"` (other events: `data-<type>` + `data-<type>-args`; flags `data-stop`, `data-self`,
  `data-keys`, `data-prevent`). One listener in `js/core.js` (`UIEvents`) calls only objects on its list
  (`UI_OBJECTS`, a `switch`, no eval); arguments are JSON data, never code. `test/xss.test.js` fails on any
  `on…=` and on any name that does not resolve. The page CSP (meta tag, so GitHub Pages has it too) allows no
  inline script and no eval, and one API host; the Cloudflare site adds frame-ancestors 'none' as a header.

## Next: moving to Cloudflare (agreed plan, in this order)
1. Deploy `worker/` (keys as Worker secrets; the Cloudflare API token is in the
   environment's network secrets for `api.cloudflare.com`). The HERE key that once
   shipped in `routiq.html` is public in git history: use a new one, delete the old.
2. Cloudflare Pages from the **private** repo, on a test `*.pages.dev` link first;
   the owner checks it on the phone before anything changes on the live link.
3. Before the GitHub Pages link goes away: a notice there — save a copy → open the
   new link → load the copy. Data is stored per site address and does not move by
   itself; installed apps must be added to the home screen again.
4. Then GitHub Pages off and `routiq` private. Code already public stays copied;
   HTML/JS sent to a browser is always readable — minify/obfuscate only slows copying.
   Real protection of the algorithm = running it on the server (`compute/`), at the
   cost of needing internet. Not decided yet.
- Google Maps JS key is visible by design: restrict it to the site's domain(s) and to
  Maps JavaScript + Places (New).

## Business decisions so far (proposals, not built)
- Plans: Free up to 10 clients; Basic €8.99/month (with VAT) up to 30 clients;
  Pro €14.99/month unlimited; yearly = 2 months free. Limit by clients, not by runs
  (a run costs us ~nothing; clients drive HERE cost and value). Stripe, no app stores.
- Per paying user per month after VAT, Stripe and services: ~€6–7 (Basic), ~€10–11 (Pro).
- Accountant: sole trader / freelancer at first; IKE once profit passes ~€50,000/year.
- Simulations (3 years, many runs; inputs are guesses until the Beta measures them):
  word of mouth + partnerships + content ≈ 30 paying in year 1, ~65–100 in year 3;
  paid ads at the assumed costs buy users at about what they bring (no profit).
  Ads pay only if one paying user costs < ~€50. ~1,000 paying needs ~1,000 sign-ups/month.
- Marketing order: associations/tutoring centres and own content first, referrals later.
  Claims must be honest: demo example −57% is a built example; real weeks measured
  −31% against the owner's own hand-made plan (−26.5% when some lessons were forced), and
  −30–39% against the first placement / random.
- Beta goal: 20–50 real professionals; measure sign-ups, % who pay, monthly churn, and
  which channel brought them; then re-run the simulation with those numbers.

## Open (needs the owner)
- Cloudflare account + HERE/Google keys for the Worker. Before HERE goes live:
  cache road matrices and fetch only new rows, and use OSRM for km with HERE only for
  a traffic factor — otherwise HERE matrix billing (origins × destinations, two
  matrices per plan) costs more per user than the subscription.
- Feedback email (`FEEDBACK_TO`), data-controller name for `PRIVACY.md` and `LICENSE`,
  a lawyer's review of the privacy draft, domain, first Beta users.
