# How the week is planned — step by step (as the code does it)

Read from the code on 2026-11-29 (js/scheduler.js, js/genetic.js). Line numbers drift;
search by function name. A normal "New plan" runs `optimizeWeek` with `timeScale 0.25`,
one attempt, phase 1 `{ backtrackMs 1000, repairMs 500 }` (since 2026-12-04), up to 3 copies in workers,
then a second round from the best week. "Search deeper" = no timeScale, 6 attempts, 45 s genetic.

## The judges (what "better" means) — they are not all the same
- Placement count only: backtracking + its repair, greedyRepair, lnsRepair, enforceConstraints, compactDays.
- Km only: choice between attempts, geoOptimize, ALNS (`calcKm`: road km, +2 km per weekend
  stop, +0.05 km per minute from day start to the first lesson, no waiting), `notWorse`/`guardedPass`.
- Km + 0.5 km per minute of waiting (`dayCost`, `_weekCost`, `isBetterStart`, `IDLE_KM_PER_MIN = 0.5`,
  i.e. 1 h waiting = 30 km): tidyDays, fillGaps, relocateForTime, rebalanceDays, ejectionChains,
  bestDayOrder, all of refineWeek, polishDays, genetic final acceptance, and `keepBest`.
- Own penalised cost: genetic and solveDay (below).
- `keepBest` (after every pass): fewer `verifySchedule` issues first, then `isBetterStart`
  (more lessons, then km + 0.5·waiting lower by > 0.05).

## 1. runMultiAttempt
Runs `scheduleAll` `attempts` times (attempt 0 in the given order, others shuffled), each
followed by `geoOptimize`. Winner: most placed, then lowest km. Attempt 0 before geoOptimize
is kept as `_baseline` (the "before" of the before/after card when there is no own week).

## 2. scheduleAll — backtracking placement
- Pairs/groups/merged blocks first (first fit, earliest legal start).
- Variable order: the task with the fewest days that still have a slot (most constrained).
- Value order: days by straight-line closeness to who is already there (empty days first);
  within a day, earliest legal start (window opening, ends of lessons + travel, 5-min grid).
- Depth-first; stops at the FIRST complete assignment (no km objective). Limits 1,000,000
  nodes or the time budget; the fullest partial assignment is kept.
- Repair of the rest: ejection chain ("remove the blocker, place, re-place the blocker"),
  depth 4 then 6.

## 3. geoOptimize (after each attempt), km only
Nearest-neighbour order per day (applied without checking km went down), then first-improvement:
move 1 lesson to another day (3 s), swap 2 (5 s), 3-day rotation (4 s), 4-day rotation (3 s).
Its km leaves out the last leg home; it probably checks windows with duration 0 (line ~1463).

## 4. ALNS (only ≥ 40 lessons, or someone missing)
- Destroy q = 10–30% (1–5) stops: random, worst (largest detour), Shaw (nearest by distance only).
- Repair: greedy cheapest insertion, or regret-2; then 2-opt on changed days.
- Accept: better (more placed / fewer km), or SA `exp(−Δkm/T)`, T from 2 km to 0 linearly.
- Adaptive weights per operator: new best 3, better 2, accepted 1; `w = 0.7·w + 0.3·reward`.
- 300 iterations without a new best → restart from best with 6 random relocations.

## 5. greedyRepair — despite the name, a single greedy pass
Students with zero lessons placed go to the earliest legal slot.

## 6. lnsRepair (only if someone is missing), counts missing students only
Pick a missing student, remove 2–4 random others from that student's days, re-place all at
earliest slots; keep only if fewer are missing.

## 7. ejectionChains (only if missing)
Insert directly, or eject 1 (who goes elsewhere), or 2 in a chain; days re-ordered exactly
(`bestDayOrder`, all orders up to 8 lessons); cheapest by km + 0.5·waiting.

## 8. Clean-ups (km + 0.5·waiting)
tidyDays (swap 2 in a day), compactDays (pull everything earlier), fillGaps (gaps ≥ 45′ filled
from other days), relocateForTime (lesson after ≥ 15′ waiting tried on other days).
These are the steps that spend km to remove waiting.

## 9. refineWeek (only ≥ 40 lessons)
blockMoves (pairs/groups/merged), ejectionChains, SISR string removals (seed + strings of 1–3
consecutive lessons in 1–3 nearby days, recreate hardest first, 1% "blinks", SA T 2 → 0.05),
interDayMoves (relocate/swap), 2-opt* (exchange tails of two days). SISR is still in the code
(CLAUDE.md once said removed); it only runs from 40 lessons.

## 10. Genetic (HGS after Vidal)
- Budget (normal run, since 2026-12-04): 0.62 s per appointment, 5–45 s; stops after 600
  children in a row with no better week. Weeks ≤ 45 lessons also run `FAST_ORDER` (CLAUDE.md).
- Moves every appointment (also pairs/groups/merged), plus missing lessons.
- Cost: km + 0.5·waiting + wTW·time warp + 50·over the daily cap + 10000·missing.
  wTW starts at 1 km/min; every 20 iterations ×1.5 if < 15% of children legal, ÷1.3 if > 25%.
- Two sub-populations (legal / not), 15–40 each. Child: each day from parent A or B (50/50),
  rest by regret-2. Education ≤ 30 rounds: relocate 1–2, swap between days, 2-opt, 2-opt*.
- Diversity counts in fitness (4 elites, 4 nearest); 150 iterations stuck → keep 4 best, refill.
- Kept only if legal after `relayoutDay`, no new issues, and better by `isBetterStart`.

## 11. polishDays → solveDay
Per day, order only: local search (relocate 1–3, swap, reverse), perturbation, 5% worse
accepted; exact branch & bound for ≤ 12 stops (all orders). Kept if the day costs less.

## 12. flexFit, rebalanceDays
Flexible weekly time split into pieces; daily cap enforced.

## Experiment 2026-11-29 (not in the app)
Owner's idea: break related lessons (distance + hours + day), repair by regret-2 with noise,
SA acceptance, a memory per client (a break that found nothing better lowers its weight ×0.8,
one that improved raises it ×1.3), and a pool of the best distinct weeks given to the genetic
as starting individuals. Same wall time as the current pipeline, 5 sets × 2 runs:
all three variants (current / new with memory / new without memory) ended on the SAME week in
every run (Athens 35: 504.0 km, Athens 40: 292.5, Volos 40: 183.8, London 40: 151.5,
FCFS bench 25: 173.0). Memory worked as intended (useless clients fell to weight 0.13–0.2) but
there was nothing left to gain on weeks of 25–40 lessons. Owner: "don't change anything, we are ok".
Untested: 60–100 lessons (p09), half the time (slow phones), the new step without the genetic.
The experiment code lived only in the session scratchpad.

## 2026-12-09: two additions to the genetic search, measured

- **Pattern move** (all of one client's lessons moved to another set of days at once,
  `GENETIC_EXP.pattern`). 60 s genetic, 3 paired runs each:
  Cordeau p09 (100 clients) +1.51% → **+0.99%** from the best known (better in 3 of 3);
  p06 (75) +2.97% → +2.77% (1 better, 1 worse, 1 equal). Owner's week (36) and the demo
  sets (35–40): the same week, found more slowly (~40% fewer children in the same time).
  **On by itself from 75 appointments** (`patternFrom: 75`), off below.
- **Pool of days + exact combination** (`GENETIC_EXP.pool`: every legal day kept, then an
  exact cover by algorithm X with a cost-share bound, at the end). On p09 it searched every
  combination of 727 remembered days in 2.2 s and found nothing better than the search had.
  **Off.** Worth trying again only for much bigger weeks with a real integer-programming solver.
- **Days shared between copies** (`GENETIC_EXP.poolShare`, 2026-12-16; an idea from a separate
  experiment where routes pooled from many seeds plus an exact combination reached the best known
  p09). Each run adds its legal days (saved by client, not by lesson number) to a shared store and the
  final combination searches all of them. p09, 30 s genetic, quick path, 6 seeds in a row: control
  best 856.6 / mean 863.6; shared best 852.6 / mean 854.3, but the combination never mixed days from
  different runs: each time it found again the best week already made (854.4), which the app's
  parallel copies already keep. The store is small (~200 legal days per run, 1,274 after 6). **Off.**
  Gain would need many more distinct good days (an archive built on purpose), not this pool.
- Bench: `npm run bench:pvrp -- --only p09 --genetic 60000 --exp pattern` (`--exp off` turns
  the automatic pattern move off for a control run).
