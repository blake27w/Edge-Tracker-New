# Edge Tracker — Session Handoff

Last updated: 2026-12-03 — **one PR open: `fix/odds-cycle-budget` — the odds budget follows the Odds API billing cycle; the `Math.max()` pull-up that read 19,255 used against 17,706 remaining is gone.** 501 tests / 343 smoke, zero failures. `main` is at `b1e15ff` (unchanged since 2026-11-09). **Two actions are still Blake's and have been since November: the DDL paste and Anthropic credits.** A third is new: `ODDS_CYCLE_RESET_DAY` on Railway.

## DO THIS, IN THIS ORDER

1. **Merge the PR** (`fix/odds-cycle-budget` → `main`). Railway redeploys; GitHub Pages rebuilds the Budget panel.
2. **Set `ODDS_CYCLE_RESET_DAY` on Railway** = the day of month your Odds API subscription renews (Odds API dashboard → subscription/usage; it is the day `x-requests-remaining` jumps back to 20,000 — it jumped on 2026-12-02, so very likely `2`). Valid 1–28. Without it the service paces by calendar until the next observed reset (~Jan 2) and `/budget.cycleSource` reads `calendar`.
3. **Run the DDL paste** (below). `nfl-line-move` has been blocked **1,112 consecutive runs since 2026-11-10**; `sharp` is blind on its history read; `nfl_line_moves` inserts fail on the missing `close_ml` column; Claude cost never persists (`persist_error: invalid input syntax for type integer: "2.8275"`).
4. **Buy Anthropic credits.** `public-splits` is failing `400 … Your credit balance is too low`. Until then the Splits tab shows lines with `—` percentages and the real reason.
5. **Decide December's odds budget.** See *The burn is real* below — the PR does not solve this.

## OWED — Blake, Supabase SQL editor, one paste (unchanged since 2026-11-08)

```sql
-- #136 (NEVER APPLIED — sharp has been blind on this since early November)
alter table line_movements add column if not exists gap_min         numeric;
alter table line_movements add column if not exists baseline_source text;
-- #145 (nfl-line-move drops every non-NFL close until this runs)
alter table nfl_line_moves add column if not exists sport    text;
alter table nfl_line_moves add column if not exists open_ml  numeric;
alter table nfl_line_moves add column if not exists close_ml numeric;
alter table nfl_line_moves add column if not exists ml_move  numeric;
update nfl_line_moves set sport = 'NFL' where sport is null
  and captured_at < 'YYYY-MM-DDTHH:MM:SSZ';   -- <- THE TIME YOU RUN THIS, UTC (not the deploy time)
-- #150 (a median moneyline is fractional on an even book count; integer columns reject the whole batch)
alter table pred_market_edges alter column price type numeric;
alter table monitor_scores    alter column price type numeric;
-- #153: Claude's dollar cost was going into an integer column
alter table api_usage alter column used   type numeric;
alter table api_usage alter column budget type numeric;
```

The `update` placeholder does not cast, so an unedited paste fails loudly and rolls the block back. No restart needed.

## What this session shipped (PR `fix/odds-cycle-budget`, D113 + D114)

**The bug.** `recordSpend()` did `budget.used = Math.max(budget.used, x-requests-used)`. Our `used` was per calendar month; the Odds API's headers count over its own billing cycle (anniversary ~the 2nd). On Dec 1 our reset-to-0 counter was pulled up to the old cycle's 19,255; on Dec 2 the API reset and `remaining` jumped to 17,706, but the monotonic `used` could never come down and was persisted in `api_usage`. `/budget` read `used 19255 / remaining 17706` on a 20,000 budget. The same pull-up most likely inflated the early-November figures that D86–D88 were built on.

**The fix.** `x-requests-remaining` is the single truth: `used = budget − remaining` whenever a header is present (`source: 'header'`), the local increment only between headers (`source: 'local'`). A header `remaining` jump > 10% of budget is a cycle reset: `cycleStart` stamped, `bySport` zeroed, the `api_usage` row re-keyed to the cycle start `YYYY-MM-DD`. Cycle state rides the season sentinel row's `by_sport` under a reserved `_cycle` key — no DDL. The governor paces against the cycle frame (`cycleFrame`), which derives the anniversary from an observed start's own UTC day, rolls forward through missed anniversaries, and is seeded by `ODDS_CYCLE_RESET_DAY` only when nothing has been observed. The sentinel must be read once before `_cycle` is written (a failed boot read no longer wipes the stored start). `/budget` gained `cycleStart, cycleEnd, cycleDay, cycleDays, cycleResetDay, cycleSource, source, lastRemaining, lastHeaderAt`; the PWA Budget panel shows the cycle. `daysInMonth` is now computed in UTC at both sites. `paceRatio > 1` is still not an alarm (D87).

**Review:** one confirmed finding (override vs observed-start truncation) and two record-integrity items (missed-reset freeze, sentinel overwrite) fixed in `cb1127f`; round 2 clean. Tester added four tests (remaining `'0'`, interleaved consumers around a reset, 422 path, integer `used` under fractional headers); suite stable ×3 and under east-of-UTC time zones.

## The burn is real

With `used` corrected the Dec 3 picture is still hot: ~2,294 credits in ~1.5 cycle-days (`line_snapshots.today` 118,720), 11.5% of the quota at ~5% of the cycle. The ×4 throttle was a true reading, not only the stale counter. `bySport` since the reset: NCAAB 870, NBA 724, NHL 536, NFL 186. The cadence tiers (`ODDS_STRIKE_MIN=8 / NEAR=15 / MID=45`) and the post-tip tail (#149) are live, so the remaining levers are the ones named in November: **Odds API tier upgrade**, or **`ODDS_SKIP_SPORTS=NCAAB`** (the largest spender and the least actionable slate). Read `/budget` daily for a week after the merge — with the cycle known, `perDay` and `pctUsed` finally mean what they say.

## Live state at close (2026-12-03 04:20 UTC)

- 54 agents up, `model = claude-haiku-4-5`, Claude calls failing on credits (`cost 2.83` this month before they ran out).
- Degraded keys: `nfl-line-move|blocked` (1,112), `sharp|blocked` (627 since Dec 1), `write|nfl_line_moves` (25). All three are the DDL.
- `book-move` is alive: `40 scored moves · 10 books`. `grading`: `graded 0 · 3 queued, 3 no final` (truthful — no finals yet). `clv`: `0 records (4 in-play, 27 untracked market)`.
- `line_snapshots` total ≈ 9.17M, `line_movements` ≈ 774k.

## Manual check after merge (2 minutes)

1. `curl -s https://edge-tracker-new-production.up.railway.app/budget | jq '{used,remaining,source,cycleSource,cycleStart,cycleDay,cycleDays}'` → `used + remaining == 20000`, `source: "header"` after the first odds run; `cycleSource: "override"` once `ODDS_CYCLE_RESET_DAY` is set, else `"calendar"` with `cycleStart: null`.
2. `curl -s …/health | jq '.agents[] | select(.name=="odds") | .lastResult'` → `credits N/20000 (R left, header) · cycle dX/31 (from 2026-12-02)` or `cycle: unknown`; no `(throttle ×4)` unless `pctUsed` really leads the cycle fraction.
3. Phone → Budget panel: shows "day X of 31 · cycle from …" instead of the calendar day.

## Follow-ups (none blocking)

1. Spend recorded while the sentinel read is failing (and no override is set) lands in the calendar-keyed row and is orphaned when the read succeeds — attribution only, `used` is header-derived (round-2 review).
2. `cycleFrame` at the exact millisecond `now === cycleEnd` reports day N+1/N for one instant (`>` vs `>=`); cosmetic.
3. The Signal strip (`index.html` ~7030) and the cost footer (~7772) still print calendar `day/daysInMonth` next to the cycle-based Budget panel; cosmetic.
4. `signal-engine`/`public-fade` dedupe-before-insert (D108); tennis snapshot writes unchunked (D99); smoke DDL regex gaps and three channels still saying "run scripts/schema.sql" (#148 review); `nfl.live` 4h vs 3.5h tail (D107); steam probe pinned to the soonest game (D94); per-book splits sourcing is a ToS/cost decision (D101); **watchdog alerts still reach zero recipients**; `smoke.mjs` has two §16s (cosmetic).

## House rules (unchanged, reinforced)

`Number('')`/`Number(null)`/`Number('  ')` are a finite `0` — type-check before coercing (`hdrNum`, `intEnv`). "Nothing happened" and "I cannot see it" must never look the same. A `blocked` reason is a constant literal (D80). Zero expected failures (D82). Read live config from the running service, not the repo (D92). Integer columns never receive medians, lines, ratios or dollar costs. The frontend is GitHub Pages, not Vercel (D100). Append-only `DECISIONS.md` conflicts are resolved by keeping every entry. **New: a counter reconciled from an external header must follow the header's own period, never a `max()` against a local period.**
