# Odds budget follows the Odds API billing cycle [SHIPPED 2026-12-03]

## Problem

`recordSpend()` (`edge-tracker-agents/src/agents/odds/index.js:646`) does `budget.used = Math.max(budget.used, Math.round(x-requests-used))`, but our counter is per calendar month while the API's headers count over its own billing cycle (anniversary day, ~the 2nd). On Dec 1 our reset-to-0 counter was pulled up to the old cycle's 19,255; the API then reset, `remaining` jumped to 17,706, and the monotonic `used` stayed at 19,255, persisted in `api_usage`. `paceMult()` (`:700`) read that as 96% spent on day 3 and throttled MID/IDLE ×4 while 17.7k real credits sat idle; the same mechanism likely inflated early-November figures (D86–D88).

## Approach

**Source of truth.** When a response carries `x-requests-remaining`, `budget.remaining = remaining` and `budget.used = monthlyBudget − remaining` (no `max()`, no monotonicity). The local `+= cost` increment survives only as the between-headers fallback (`source: 'local'`). `hdrNum` null-handling is kept as-is (D10/D80).

**Cycle detection.** A header `remaining` that is higher than the last-seen `remaining` by more than `RESET_JUMP = 0.10 × monthlyBudget` (2,000 on starter) is a cycle reset: `cycle.start = now`, zero `budget.used`/`budget.bySport`, switch the month-row key, log once at info. Local decrements never raise `remaining`, so only headers can trigger it; sub-threshold jitter (parallel consumers, API rounding) cannot. First-ever header (no `lastRemaining`) records, never detects.

**Cycle frame.** Anniversary day = `oddsApi.cycleResetDay` (env override, 1–28) if set, else `cycle.start`'s UTC day-of-month. `cycleEnd` = that day next month (clamped to the month's length); `cycleDays = (cycleEnd − cycleStart)/DAY`; `cycleDay = floor(elapsed/DAY)+1`; `frac = clamp(elapsed/(cycleDays·DAY), 0.02, 1)`. With the override set and no observed start, `cycleStart` is seeded to the most recent occurrence of that day — so Blake can make the cycle known on deploy day. With neither: `cycleStart: null`, the governor uses today's calendar `dayFrac` **but with the pull-up gone**, `/budget.cycle.source: 'calendar'`, summary says `cycle: unknown`.

**Per-cycle counters, one key change.** The month row stays `provider: 'odds'`, but its `month` key becomes `cycleKey()` = `cycleStart.slice(0,10)` (e.g. `2026-12-02`) when known, else `monthKey()` (today's behaviour). `bySport`, ceilings and the football floor therefore reset at the API's reset, not the 1st; a calendar rollover does nothing. `loadBudget` matches `{provider:'odds', month: cycleKey()}`, so a restart mid-cycle finds its row. The PWA's `api_usage?provider=eq.odds&order=updated_at.desc&limit=1` read (index.html:6211) is unaffected — it never filters on `month`.

**Persistence, no DDL.** Cycle state rides the existing sentinel row (`SEASON_ROW`, D90) inside `by_sport` under a reserved key `_cycle`. `seasonVerdicts` iterates `SPORTS`, so the key must be **split off at read** (`const { _cycle, ...rest } = row.by_sport`) and **merged at write** (`by_sport: { ...seasonState, _cycle: cycleState }`); otherwise `seasonState = nextState` (`:1328`) silently drops it. The month row's `by_sport` stays numbers-only (`odds-season-simulation.test.js:455` pins this).

**Rejected.** (a) Deriving `used` from `x-requests-used` directly: the header pair sums to the *plan's* quota, which can disagree with `ODDS_API_TIER`; `monthlyBudget − remaining` keeps one budget number, and the mismatch is logged instead. (b) A new `api_usage` column or table: the DDL backlog is unrun (D69/D70, HANDOFF). (c) Keeping calendar-keyed month rows and carrying counters across the 1st: needs "newest row" reads plus a cycle stamp on the month row, which breaks the numbers-only pin — more moving parts for the same result. (d) Calendar `dayFrac` with cycle-based `used`: that is exactly the ×4 bug with the pull-up removed; still wrong for the ~2 days between the 1st and the anniversary.

## Data model / API changes

Sentinel `api_usage` row (`provider:'odds-season', month:'state'`), `by_sport` jsonb gains:
```json
"_cycle": { "start": "2026-12-02T03:11:40.000Z" | null, "lastRemaining": 17706 | null,
            "lastSeenAt": "ISO", "resets": ["ISO", "..."] }   // resets capped at last 3
```
Month row: `month` is now `cycleKey()` (`YYYY-MM-DD` when cycle known, `YYYY-MM` otherwise). Columns unchanged.

`/budget` (via `getOddsBudget()`), additive — existing fields keep their names; `perDay`, `projectedMonthly`, `monthPct`, `paceRatio` are computed against the cycle frame when known (calendar otherwise). `paceRatio > 1` is still not an alarm (D87/#134):
```
cycleStart: ISO|null, cycleEnd: ISO|null, cycleDay: int|null, cycleDays: int|null,
cycleResetDay: int|null, source: 'header'|'local', cycleSource: 'observed'|'override'|'calendar',
lastRemaining: number|null, lastHeaderAt: ISO|null
```
`dayOfMonth`/`daysInMonth` remain calendar values (their names are honest). `month` carries the row key.

Config: `oddsApi.cycleResetDay` = `intEnv(env.ODDS_CYCLE_RESET_DAY, null)`, accepted only when `1..28` (else `console.warn` naming the variable, not the value; falls back to `null`). The agent reads `oddsApi.cycleResetDay ?? null` (mocked-config idiom, D107).

Run summary: `credits ${used}/${budget} (${remaining} left, ${source})` and a new segment `· cycle d${cycleDay}/${cycleDays} (from ${cycleStart.slice(0,10)})` or `· cycle: unknown`. `data` gets `cycleReset: true` on the run that detected one.

## File-by-file plan

**`edge-tracker-agents/src/agents/odds/index.js`**
- `:98` budget object: add `source: 'local'`. New module state `let cycleState = { start: null, lastRemaining: null, lastSeenAt: null, resets: [] }`.
- `:106` keep `monthKey()`; add `cycleKey()`, and exported pure helpers `cycleFrame(now, cycleStartIso, resetDay)` → `{ cycleStart, cycleEnd, cycleDay, cycleDays, frac, cycleSource }` (handles null start, override seeding, clamped anniversary) and `isCycleReset(prevRemaining, remaining, monthlyBudget)` → bool (`RESET_JUMP_FRAC = 0.10` literal beside it).
- `:108` `getOddsBudget()`: compute from `cycleFrame(...)`; emit the new fields listed above.
- `:548` `loadBudget()`: read the sentinel **first**, split `_cycle` off into `cycleState` (type-check: `start` ISO-parseable or null, `lastRemaining` finite number or null; anything else → defaults), then read the month row by `cycleKey()`. Set `budget.source = 'local'`.
- `:572` `persistBudget()`: month row uses `budget.month` (already the key); sentinel writes `by_sport: { ...seasonState, _cycle: cycleState }`. The two-try/catch shape and order are unchanged (smoke `:1118` pins it).
- `:640` `recordSpend()`: keep the local increment; then if `remaining != null`: `if (isCycleReset(cycleState.lastRemaining, remaining, monthlyBudget)) startNewCycle(now)`; `budget.remaining = remaining; budget.used = Math.max(0, monthlyBudget − remaining); budget.source = 'header'`; update `lastRemaining/lastSeenAt`. **Delete line 646.** Drift log: if `|localUsedBefore − headerUsed| > max(100, 0.05 × monthlyBudget)` log once per run (`driftLogged` flag reset at the top of `run()`); if `hdrNum(hdr.used) + remaining !== monthlyBudget` log once per process (tier/plan mismatch). Else branch: `budget.remaining = max(0, monthlyBudget − used)`, `source = 'local'`.
- New `startNewCycle(nowIso)`: `cycleState.start = nowIso; resets.push(nowIso).slice(-3)`; `budget.month = cycleKey(); budget.used = 0; budget.bySport = {}`; `lastKeyFetch` untouched; `logger.info('odds', 'billing cycle reset detected — ...')`.
- `:700` `paceMult()`: `const { frac } = cycleFrame(new Date(), cycleState.start, oddsApi.cycleResetDay ?? null); target = monthlyBudget × frac`; thresholds unchanged.
- `:1308` after `loadBudget()`: reset `driftLogged`. `:1346` exhausted summary unchanged. `:1592` summary: add the `source` and cycle segments; `data.cycleReset`.

**`edge-tracker-agents/src/config/index.js`** — beside `ODDS_POSTTIP_MIN` (`:153`): `ODDS_CYCLE_RESET_DAY` via `intEnv`, range-checked 1–28, warn once; export on `oddsApi.cycleResetDay` (`:367` block).

**`edge-tracker-agents/.env.example`** — new block after the post-tip section: what the knob is, that 29–31 are rejected (the API clamps anniversaries; so do we), and that leaving it unset means the cycle is learned at the first observed reset.

**`index.html`** — three sites only: `:7369`, `:7375`, `:7748` use `b.cycleDay||b.dayOfMonth` / `b.cycleDays||b.daysInMonth`, and `:7369` prints `b.cycleStart? 'cycle from '+b.cycleStart.slice(0,10) : b.month`. No other PWA change.

**`edge-tracker-agents/test/odds-budget-cycle.test.js`** (new; own process, mocks the whole config/db/utils objects like `odds-budget-gate.test.js`; clock pinned with `mock.timers.enable({ apis: ['Date'], now })`, D111 idiom) — see Test plan.
**`edge-tracker-agents/test/odds-season-simulation.test.js:445`** — skip the `_cycle` key in the per-sport shape loop (it is not a sport). No other existing test should need edits; if one does, it is pinning the bug.
**`tools/smoke.mjs`** — new `ok()`s in the §budget area (`~:1007`): pull-up gone (`!/Math\.max\(budget\.used, Math\.round\(used\)\)/`), `_cycle` written on the sentinel and split at read, `cycleStart` published, `/paceRatio\s*>\s*1/` still absent from any alarm path, `.env.example` documents `ODDS_CYCLE_RESET_DAY`, config reads it via `intEnv`.
**`DECISIONS.md`** — append **D113** (D112 is last; numbering is by reservation, D95–D98 style note if a collision appears): the max() pull-up vs. the API cycle; `remaining` as the single truth and why not `x-requests-used`; `_cycle` on the sentinel with the split/merge requirement; month row keyed by cycle; calendar fallback without pull-up; `paceRatio` still not an alarm; the Dec 3 numbers (`used 19255 / remaining 17706 / throttle ×4`) as the live evidence; that early-November figures (D86–D88) were likely inflated by the same mechanism.

## Risks & open questions

1. **Blake: what is the actual anniversary day?** Read it from the Odds API dashboard and set `ODDS_CYCLE_RESET_DAY` on Railway at deploy; without it the cycle stays `unknown` until the next reset (~Jan 2) and pacing is calendar-based (but correct in `used`).
2. Setting the override on deploy day switches the month-row key → `bySport` restarts at 0 for this cycle (Dec 1–3 attribution is lost from ceilings). Accepted: it is 2 days of a 30-day cycle and the credits are real.
3. Cycle state is persisted only when `persistBudget()` runs (end of each odds run, ~3 min). A reset detected by a discretionary consumer between runs lives in memory until then; a crash in that window re-detects on the next header (`lastRemaining` is still the old low value). Acceptable.
4. If the API never resets by `cycleEnd` (e.g. plan paused), `frac` clamps to 1 and the governor stops throttling; the summary should say `cycle: overdue` — builder may add this if cheap; not required.
5. The 10% threshold is a literal; if Blake's other consumers ever burn >2,000 credits between two odds responses the ordinary direction (down) is unaffected, so no false reset is possible from spend alone.

## Test plan

**Unit (`odds-budget-cycle.test.js`, zero expected failures, D82):**
- Header present → `used === monthlyBudget − remaining` even when the local counter is higher (seed month row `used: 19255`, header `remaining: 17706` → `used 2294`, `source 'header'`). Mutation: restoring line 646 must fail this.
- Header missing (`headers.get → null`) → `used` increments by `x-requests-last`/3, `remaining` = budget − used, `source 'local'`; a null header never zeroes `remaining` (the D10 trap).
- Reset detection: `lastRemaining 745` → header `17706` → `cycleStart` set, `bySport` `{}`, `budget.month` becomes `YYYY-MM-DD`; jump of `+1500` does not detect; first-ever header does not detect. Sentinel upsert carries `_cycle` with `start`/`lastRemaining`; a reload from that row (fresh import, mocked select) restores both and `_cycle` is absent from `seasonState`.
- `cycleFrame`: override day 2 on Dec 3 → start Dec 2, `cycleDays 31`, `cycleDay 2`; start Jan 30 → end Feb 28 (clamp); null start, no override → `cycleSource 'calendar'`, frac equals today's calendar fraction.
- `paceMult` via `run()` summary: pinned clock Dec 3, cycle start Dec 2, `used 2294` → no `(throttle ×`; same `used` with cycle unknown and calendar day 3 → also no throttle (pull-up gone); `used 19255` on cycle day 2 → `×4`.
- Month row's `by_sport` values are all numbers; sentinel `_cycle` is the only non-sport key.

**Smoke:** the §budget pins above; `npm test` and `node tools/smoke.mjs` both 0 failed.

**Manual (2 minutes, after Railway deploys):**
1. `curl -s https://edge-tracker-new-production.up.railway.app/budget | jq '{used,remaining,budget,source,cycleStart,cycleDay,cycleDays,cycleSource,paceRatio}'` — expect `used + remaining == budget`, `source: "header"` after the first odds run, `cycleStart` non-null if `ODDS_CYCLE_RESET_DAY` is set (else `null` and `cycleSource: "calendar"`).
2. `curl -s .../health | jq '.agents.odds.lastResult'` — summary ends with `credits N/20000 (M left, header) · cycle d2/31 (from 2026-12-02)` (or `cycle: unknown`) and has no `(throttle ×4)` while `used/budget < frac`.
3. Supabase: `select month, used, by_sport from api_usage where provider in ('odds','odds-season') order by updated_at desc limit 3;` — the odds row's `month` is the cycle key, the sentinel's `by_sport._cycle.lastRemaining` matches `/budget.remaining`.
4. Phone: Signal → Budget shows `day 2 of 31 · cycle from 2026-12-02` and the pace tile no longer reads ~2.4×.
