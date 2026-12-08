# Edge Tracker — Session Handoff

Last updated: 2026-12-08 — **one PR open: `fix/dedupe-before-insert` — `signal-engine`/`public-fade` record the `monitor_scores` dedupe key only after the row lands, seed from the slate on boot, and the PWA prints the budget day cycle-first.** 525 tests / 350 smoke, zero failures. `main` is at `292942f` (#154, the cycle-budget fix, merged and live 2026-12-03). **Three actions are Blake's; none has moved since Dec 3: `ODDS_CYCLE_RESET_DAY`, the DDL paste, Anthropic credits.**

## DO THIS, IN THIS ORDER

1. **Merge the PR** (`fix/dedupe-before-insert` → `main`).
2. **Set `ODDS_CYCLE_RESET_DAY` on Railway** = the Odds API renewal day (`x-requests-remaining` jumped back to 20,000 on 2026-12-02 → almost certainly `2`). Valid 1–28. Until set, `/budget.cycleSource` reads `calendar` and the governor paces against the calendar month.
3. **Run the DDL paste** (below). `nfl-line-move|blocked` and `sharp|blocked` are the only degraded keys and both are this paste.
4. **Buy Anthropic credits.** `public-splits` reads `skipped — no Claude`; `public-fade` therefore has nothing to fade; the Splits tab shows `—`.
5. **December's odds budget is on course to run out ~Dec 19.** See *The burn*.
6. **Merge `feat/ledger-consolidation`, then run the ledger import** (see *Ledger consolidation*).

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

## Ledger consolidation (PR `feat/ledger-consolidation`, D116)

Brings the "Edge Tracker Ledger" claude.ai artifact into the repo; the artifact stops being a system of record. **Branch contents:** `ledger/models/` (the seven model files, verbatim: `price.py`, `clv.py`, `nflprops.py`, `nbaprops.py`, `nbaprops_v1.py`, `fetch_data.sh`, `README.txt`); `ledger/export/*.jsonl.gz` (board 2,587 · proj 324 · splits 58 · discrepancies 33 · meta 2 = **3,004 docs**, redacted to `owner`, built by `ledger/export/build-export.mjs`); `ledger/private/` gitignored at the root (plays/clv with stakes — never committed); `edge-tracker-agents/scripts/migrate-ledger.sql` (`ledger_docs` jsonb doc table, RLS on, no anon policy); `edge-tracker-agents/scripts/import-ledger.js` (dry run by default, `--write` upserts in chunks of 200 on `(collection, doc_id)`); `ledger/README.md`; `docs/archive-sweep.md`.

**Import steps (after merge):** (1) paste `scripts/migrate-ledger.sql` in the Supabase SQL editor; (2) extract `ledger-private.tar.gz` at the repo root → `ledger/private/*.jsonl.gz`; (3) `cd edge-tracker-agents && node scripts/import-ledger.js` — dry run, no credentials needed, expect **3,206 docs with the private data (3,004 without)**; (4) `node --env-file=.env scripts/import-ledger.js --write`; non-zero exit on any failed chunk, row contents never logged.

**Not done yet:** `lines` + `props` (~13.2k docs) are not exported — second pass. The scheduled cloud line-check task still writes to the artifact; it needs repo + Supabase access (service-role key) before it can write to `ledger_docs` instead.

## What this session shipped (PR `fix/dedupe-before-insert`, D115)

**Item A — dedupe after landing (D108 follow-up).** Both agents keyed `monitor_scores` rows by `game_id|market|side` in a memory-only set and added the key at BUILD time. A rejected batch (live for weeks: the integer `price` column) therefore left rows that were never rebuilt, and a restart emptied the set so landed rows were rebuilt as duplicates. Now: the key is added only after `db.insert` returns (`persisted` set in signal-engine, separate from `alerted` so a play still notifies exactly once; `fadePersisted` in public-fade); on each run a bounded pre-read of the slate's existing rows (`in: { game_id: slateIds, status: ['pending','win','loss','push'] }`, fade additionally `tier: 'FADE (obs)'`, limit 1000) seeds the set so a restart cannot duplicate. `expired` is excluded on purpose — a rescheduled game may carry an expired old row and a fresh qualifying play (grading/index.js:405). A pre-read that throws warns once and does not block the write (duplicates over loss, both logged). A pre-read returning ≥1000 rows warns once that dedupe coverage may be incomplete (PostgREST default `max-rows`). D108 reporting (`written`/`lost`/`BLOCKED_WRITE`) is byte-identical. `monitor_scores` has no unique constraint, so upsert was not an option and no DDL was added.

**Item B — cosmetics.** `cycleDayLabel()` in the PWA: the Signal strip and the cost-widget footer read `cycleDay/cycleDays/cycleStart` when the cycle is known and fall back to the calendar wording when not; old cached payloads never render `null`. `tools/smoke.mjs`'s duplicate §16 is renumbered (now §17–§20).

**Review:** round 1 found one CONFIRMED regression — removing the build-time add also removed public-fade's only in-batch dedupe, so two identical splits rows (ordinary Claude output) landed twice — fixed with a per-run `seen` set; plus two hardenings (pre-read limit/clamp warn, status filter). Round 2 found the `expired` suppression gap on rescheduled games; fixed. Tester added 12 tests (read recovery, null-data insert, same-key cross-talk between the two agents, slate change, seed fold, `cycleDayLabel` in a vm against seven payload shapes).

## The burn

`/budget` 2026-12-08 17:18 UTC: **used 8,864 / remaining 11,136**, `source: header`, `pctUsed 44.3` at ~22% of the calendar month (cycle unknown — the override is unset). Throttle ×4 has been continuous and the pace is still ~1,480/day → **exhaustion around Dec 19**, then ~13 days with core ingestion stopped. `bySport` this cycle: NCAAB and NBA lead. Levers, unchanged since November and now urgent: **Odds API tier upgrade** or **`ODDS_SKIP_SPORTS=NCAAB`** on Railway (no deploy needed; config is read live).

## Live state at close (2026-12-08 17:18 UTC)

- 54 agents up. Degraded: `nfl-line-move|blocked` (264 since its last re-latch), `sharp|blocked` (1,577). Both are the DDL.
- `public-splits`: `skipped — no Claude` (credits). `signal`: `0 qualifying plays from 55 games`. `grading`: `no completed plays to grade`.
- #154 is doing its job: `used + remaining = 20,000`, `source: header`.

## Manual check after merge (2 minutes)

1. `curl -s https://edge-tracker-new-production.up.railway.app/health | jq '.agents[] | select(.name=="signal" or .name=="public-fade") | {name,lastResult,error}'` → summaries unchanged in shape (`N qualifying plays (M new, K written)`); no `blocked`.
2. Phone → Signal strip: reads `day X of 31 · cycle from …` once `ODDS_CYCLE_RESET_DAY` is set; `day X/31` (calendar) until then. Cost widget footer likewise. Never `null`.
3. After the DDL paste lands and the first qualifying play writes: `select game_id, market, side, count(*) from monitor_scores where created_at > now() - interval '1 day' group by 1,2,3 having count(*) > 1` → zero rows.

## Follow-ups (none blocking)

1. Signal-engine's seed is untiered, so a fade row that lands FIRST on a shared `game|market|side` masks the signal play (pre-existing; orchestrator order is signal → fade so it does not occur in practice; D115 "left alone").
2. Spend recorded while the sentinel read is failing (no override set) lands in the calendar-keyed `api_usage` row and is orphaned when the read succeeds — attribution only (#154 round-2).
3. `cycleFrame` at the exact ms `now === cycleEnd` reports day N+1/N for one instant; cosmetic.
4. Watchdog alerts reach zero recipients — **configuration, not code**: set `ALERT_EMAILS` + `SMTP_HOST/SMTP_USER/SMTP_PASS` (or `ALERT_NUMBERS` + the three `TWILIO_*`) on Railway. One code gap behind it: a `subscribers` row cannot deliver email unless `ALERT_EMAILS` is also set (`utils/index.js` mailer gate). Alternative that needs no credentials: an Alerts tab in the PWA reading `degraded` + `alert_log`.
5. tennis snapshot writes unchunked (D99); smoke DDL regex gaps and three channels still saying "run scripts/schema.sql" (#148 review); `nfl.live` 4h vs 3.5h tail (D107); steam probe pinned to the soonest game (D94); per-book splits sourcing is a ToS/cost decision (D101).

## House rules (unchanged, reinforced)

`Number('')`/`Number(null)`/`Number('  ')` are a finite `0` — type-check before coercing (`hdrNum`, `intEnv`). "Nothing happened" and "I cannot see it" must never look the same. A `blocked` reason is a constant literal (D80). Zero expected failures (D82). Read live config from the running service, not the repo (D92). Integer columns never receive medians, lines, ratios or dollar costs. The frontend is GitHub Pages, not Vercel (D100). Append-only `DECISIONS.md` conflicts are resolved by keeping every entry. A counter reconciled from an external header follows the header's own period (D113). **New: a dedupe key is recorded when the row LANDS, never when it is built; and the seed that protects a restart must exclude states a legitimate new row can coexist with.**
