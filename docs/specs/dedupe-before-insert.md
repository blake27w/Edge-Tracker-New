# Dedupe after landing (D108 follow-up) + cycle-budget cosmetics (#154) [SHIPPED 2026-12-08]

Branch `fix/dedupe-before-insert`. One PR, two items. No DDL.

## Problem

`signal-engine` and `public-fade` add their `game|market|side` dedupe key to an in-memory Set *while building* the `monitor_scores` row, before the batch insert; a rejected batch (the unrun `price numeric` DDL, live since 2026-11-10) therefore leaves the keys recorded and the rows gone — the next run builds nothing, reports `written 0, lost 0`, and the orchestrator clears the block. `public-fade` additionally never reads the DB, so every restart re-writes every current fade. Separately, the Signal strip and cost-widget footer still print calendar `day 3/31` / `resets monthly` beside a Budget panel that now speaks in billing-cycle days (D113), and `tools/smoke.mjs` has two sections numbered §16.

## Findings (read, not assumed)

1. **Key and home.** Both agents key on `` `${game_id}|${market}|${side}` ``. `signal-engine/index.js:45 alerted` (memory only; `.add` at :286 during row build; it also gates notifications at :323). `public-fade/index.js:20 fadePersisted` (memory only; `.add` at :100 during build). Neither is seeded from the DB on boot. `signal-engine:306` reads `monitor_scores status=pending limit 3000` each run that has `newAlerts`, but only to *filter* `dbRows` — it never feeds `alerted`.
2. **Today.** (a) Total rejection: keys stay set, rows never re-attempted, block self-clears next run (D108's gap). (b) Partial success: **impossible** — `db/index.js:69 insert()` is one `.insert(rows).select()`, unchunked; PostgREST applies it as one statement (comment at :62). (c) Restart: `signal-engine` is protected by the pending read unless that read throws (silent `catch` at :308 → memory-only → duplicates); `public-fade` duplicates unconditionally.
3. **No usable unique constraint.** `schema.sql:262-290` — `id uuid` PK only; both indexes are non-unique. Upsert/`ignoreDuplicates` is not available, and new DDL is off the table (D69/D70). Pre-existing, noted not fixed: signal-engine's pending read does not exclude `tier='FADE (obs)'` rows, so a fade row can suppress a signal-engine play on the same key.
4. **Payload fields.** `/budget` (`odds/index.js:236-262`) carries `dayOfMonth, daysInMonth` (always calendar) and `cycleStart, cycleEnd, cycleDay, cycleDays, cycleSource` (all null while the cycle is unknown). `index.html:7369/7375/7748` already read cycle-first; smoke `:1062-1065` pins those three lines verbatim — **do not touch 7748**.

## Approach

**A. Record a key only when its row LANDED; seed from the DB for the current slate.**

- `signal-engine`: keep `alerted` exactly as it is — it is the *notification* dedupe (an alert must not re-fire when a batch is rejected; the SMS already went). Add a second module-level `const persisted = new Set()` for the *DB* dedupe. Candidates for the insert come from `plays` (all currently qualifying), not `newAlerts`: `toPersist = plays.filter(k ∉ persisted ∧ k ∉ pendingKeys)`. On a landed insert, `persisted.add(k)` for every row sent; on a thrown insert add nothing, so the same rows are rebuilt next run while they still qualify. The pending read becomes bounded to the slate (`in: { game_id: [...slate ids] }`, `match: { status: 'pending' }`, `limit: 3000`), runs only when there is at least one candidate not already in `persisted`, and its keys are folded into `persisted`. A failed read logs `warn` once per process (not silent) and falls back to memory.
- `public-fade`: `fadePersisted` keeps its name and becomes "landed": remove the `.add` at :100, build `gradeable` for keys not in the set, add all keys after a successful insert. Add the same bounded pre-read with `match: { status: 'pending', tier: 'FADE (obs)' }` so only fade rows seed it.
- Reporting from D108 is unchanged: `let written = 0, lost = 0;`, `written = toPersist.length` on success / `lost = toPersist.length` on throw, `blocked: written === 0 && lost > 0 ? BLOCKED_WRITE : undefined`, error log with the DB message, `BLOCKED_WRITE` literal untouched. Add `data.retried` (candidates not in this run's `newAlerts` / newly built) to `data` only — never to the summary (the write-honesty test pins the summary parens).
- `pred-market` already rebuilds every run and has no key set — no change.
- Rejected: upsert with `ignoreDuplicates` (no unique constraint); new unique index (unrun DDL backlog); dropping `alerted` in favour of the DB set (would re-send alerts every 2 min while the DDL is unrun).

**B. Cosmetics.** A small helper beside `sigNum` (`index.html:7110`), every access defaulted for `etBagCache` replays of old payloads:
```js
function cycleDayLabel(b){b=b||{};
  if(b.cycleStart&&b.cycleDay!=null&&b.cycleDays!=null)return{day:b.cycleDay,days:b.cycleDays,cycle:true,start:String(b.cycleStart).slice(0,10),end:b.cycleEnd?String(b.cycleEnd).slice(0,10):null};
  if(b.dayOfMonth!=null&&b.daysInMonth!=null)return{day:b.dayOfMonth,days:b.daysInMonth,cycle:false};
  return null;}
```
- `:7030` Signal strip: `l=cycleDayLabel(bd)`; render `(l.cycle?'cycle day ':'day ')+'<b>'+esc(String(l.day))+'</b>/'+esc(String(l.days))` when `l`, else nothing (as today).
- `:7772` footer: `l&&l.cycle ? 'cycle from '+esc(l.start)+(l.end?' · resets '+esc(l.end):'') : 'resets monthly · '+esc(b.month||'')`.
- `tools/smoke.mjs`: rename `:1337 // ── 16. CLV alarm population` → `17.`, `:1352 17.` → `18.`, `:1410 18.` → `19.`, `:1444 19.` → `20.`. Cross-references inside smoke.mjs mention only §10 and §14 (`:1445,1473,1485,1588`) — nothing to shift. HANDOFF's "two §16s" line is rewritten at /wrap; DECISIONS untouched.

## Data model / API changes

None. No DDL, no new endpoint fields. `data.retried` (integer) added to both agents' run result.

## File-by-file plan

- `edge-tracker-agents/src/agents/signal-engine/index.js` — add `persisted` Set (:45 area) with a comment separating it from `alerted`; replace :302-320 with: candidate filter over `plays`, bounded slate read (`in.game_id`), seed `persisted` from the read, insert, `persisted.add` on success only, `data.retried`; warn-once on read failure. Keep the D108 comment block and the `commence_time` strip.
- `edge-tracker-agents/src/agents/public-fade/index.js` — drop `.add` at :100; after the loop, bounded read keyed `tier:'FADE (obs)'`, seed, insert, add on success only; `data.retried`.
- `edge-tracker-agents/test/monitor-scores-dedupe-after-landing.test.js` (new) — idiom of `monitor-scores-write-honesty.test.js`; mocked db with a mutable `rejectNext` flag and a recorded `inserts[]`/`selects[]`. Three consecutive `run()`s per agent: rejected → `written 0, lost 1, blocked`; landed → same key inserted, `written 1, lost 0, retried 1`, no `blocked`; third → `monitor_scores` insert not called, `written 0, lost 0`. `notifyAll` counter equals 1 across all three signal runs. Select called with `match.status==='pending'` and `in.game_id` equal to the slate ids; select throwing → run still writes.
- `edge-tracker-agents/test/monitor-scores-dedupe-restart.test.js` (new, separate file = fresh module state = restart) — `db.select` returns the slate's row for both agents' selectors; assert no `monitor_scores` insert, `written 0, lost 0`, `blocked` undefined.
- `tools/smoke.mjs` — §18 block (:1429-1442): keep the existing regexes; add per agent `code.indexOf('persisted.add(') > code.indexOf("await db.insert('monitor_scores'")` (set name `fadePersisted` for public-fade) and that no `persisted.add(` / `fadePersisted.add(` occurs before that insert; add an index.html pin that `resets monthly` only appears inside a `cycleStart`-guarded fallback and that `cycleDayLabel(` is defined and called at both sites. Renumber sections as above.
- `index.html` — helper + :7030 + :7772 as above. Nothing else.
- `DECISIONS.md` — append **D115 (2026-12-03)**: keys recorded after landing, not at build; `alerted` stays as notification dedupe (separate concern: an alert sent once vs a row persisted once); bounded slate pre-read makes restart idempotent without DDL; upsert rejected (no unique constraint), unique index rejected (unrun backlog); partial-batch case ruled out by reading `db.insert` (unchunked, single statement); `data.retried` is the visible trace of a self-heal; cosmetics B as a footnote.
- `HANDOFF.md` — rewritten at /wrap (follow-ups 3 and the two "cosmetic" items drop out).

## Risks & open questions

- While the DDL stays unrun, each run now rebuilds and re-attempts the same rows: one rejected statement every 2 min per agent instead of none. That is the intended "blocked stays blocked" behaviour (D80), and the cost is one failed INSERT. Confirm Blake is fine with `/health` showing the block persistently until the paste.
- `plays` as the candidate source means a play that was alerted and then stops qualifying before the DDL lands is never persisted — accepted; it is not a play any more.
- Signal-engine's pending read still sees fade rows (pre-existing cross-suppression). Fix separately or accept.
- `in.game_id` with a ~150-id slate is a long PostgREST URL; well under limits, but chunk at 200 ids if the slate ever grows.

## Test plan

- Tester: `npm test` in `edge-tracker-agents/` green, both new files pass; mutation checks — move `persisted.add` back before the insert → rebuilt-next-run test red; remove the pre-read → restart test red; drop the `alerted` gate → notify-once assertion red. `node tools/smoke.mjs` green with the new pins; verify by hand that the D108 regexes at `:1437-1440` still match.
- Verifier, 2 minutes after deploy: `curl -s https://edge-tracker-new-production.up.railway.app/health | jq '.agents[] | select(.name=="signal-engine" or .name=="public-fade") | {name,lastResult,blocked}'` → before the DDL `… 0 written, N lost`, `blocked` set and *staying* set run after run (no longer self-clearing); after the DDL the first run shows `written N` with `data.retried > 0`, then `written 0, lost 0`, no `blocked`. `curl …/budget | jq '{cycleStart,cycleDay,cycleDays}'`, then phone → Signal strip reads `cycle day X/31` when `cycleStart` is set and `day X/31` when null; cost footer reads `cycle from 2026-12-02 · resets 2027-01-02` or `resets monthly · 2026-12`; never `null`/`undefined` anywhere.
