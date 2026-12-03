// ══════════════════════════════════════════════════════════════
// The odds budget follows the Odds API's BILLING cycle, not the calendar (D113).
//
// The live failure (Dec 3): our per-calendar-month counter reset to 0 on Dec 1
// and was pulled UP to the header's x-requests-used (19,255, the OLD cycle's
// total) by `Math.max(budget.used, used)`; the API reset on the 2nd and
// `remaining` jumped to 17,706, but the monotonic `used` stayed at 19,255 —
// 96% spent on day 3 — and the governor throttled MID/IDLE ×4 over 17.7k idle
// credits. These tests drive the REAL agent through recordOddsSpend() and
// run() on a pinned clock and pin: the header's `remaining` as the single
// truth (no max()), the local counter as the between-headers fallback only, a
// reset detected from a jump in `remaining`, the cycle state persisted on the
// season sentinel under `_cycle` and split back off at read, and the pace
// governor measuring against the cycle.
//
// Own file and own process: node:test cannot re-mock within a file, and the
// mocked config/db objects are shared by every module instance imported here
// (the `?restart=` imports are fresh processes in all but name).
// ══════════════════════════════════════════════════════════════
import { test, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';

const ALLOC = { NFL: 0.32, NCAAF: 0.16, MLB: 0.14, NBA: 0.10, NCAAB: 0.06, NHL: 0.06,
  SOCCER: 0.03, UFC: 0.04, BOXING: 0.02, WNBA: 0.02, TENNIS: 0.03, GOLF: 0.02 };
const BUDGET = 20000;
const SPORTS = { NFL: { key: 'americanfootball_nfl' }, NBA: { key: 'basketball_nba' } };

// ── The clock (D111 idiom) ─────────────────────────────────────
// The API reset at 03:11:40Z on Dec 2 — the moment the live headers jumped.
const RESET_AT = '2026-12-02T03:11:40.000Z';
const DEC3 = '2026-12-03T15:00:00.000Z';

// ── The table ──────────────────────────────────────────────────
const table = new Map();
const rowKey = (r) => `${r.provider}|${r.month}`;
const clone = (x) => JSON.parse(JSON.stringify(x));
const writes = [];
let selectFails = 0;                                   // the next N selects throw (a Supabase blip)
const db = {
  isConnected: () => true,
  select: async (tbl, cols, opts) => {
    if (selectFails > 0) { selectFails--; throw new Error('fetch failed'); }
    if (tbl !== 'api_usage') return [];
    const r = table.get(rowKey((opts && opts.match) || {}));
    return r ? [clone(r)] : [];
  },
  upsert: async (tbl, row) => {
    if (tbl !== 'api_usage') return { count: 1 };
    writes.push(clone(row));
    table.set(rowKey(row), clone(row));
    return { count: 1 };
  },
  insert: async () => ({ count: 1 }),
};
const lastWrite = (provider) => writes.filter((w) => w.provider === provider).at(-1);

// ── The feed ───────────────────────────────────────────────────
// `hdr` is what every odds response carries; null = no usage headers at all.
let hdr = null;
const headersOf = (h) => ({
  get: (name) => (h ? ({ 'x-requests-remaining': h.remaining, 'x-requests-used': h.used, 'x-requests-last': h.last }[name] ?? null) : null),
});
const realFetch = global.fetch;
global.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/sports?')) {
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => Object.values(SPORTS).map((s) => ({ key: s.key, active: true })) };
  }
  return { ok: true, status: 200, headers: headersOf(hdr), json: async () => [] };
};

const cfg = {
  oddsApi: { allocation: ALLOC, monthlyBudget: BUDGET, tier: 'starter', key: 'test-key',
    seasonGraceDays: 14, footballSports: ['NFL', 'NCAAF'], footballPriority: 'false',
    footballPriorityOn: () => false, base: 'https://api.the-odds-api.com/v4' },
  SPORTS, BOOKS: ['draftkings'], BOOK_LABELS: { draftkings: 'DK' },
  rules: { oddsReserve: 1000, unitDollars: 100 }, dryRun: true,
};
const logs = [];

let mod;
let restarts = 0;
const fresh = async () => import(`../src/agents/odds/index.js?restart=${++restarts}`);
const spend = (sport, h) => mod.recordOddsSpend(sport, { headers: headersOf(h) });

before(async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse(RESET_AT) });
  mock.module(import.meta.resolve('../src/config/index.js'), { defaultExport: cfg });
  mock.module(import.meta.resolve('../src/db/index.js'), { defaultExport: db, namedExports: { isMissingRelation: () => false } });
  mock.module(import.meta.resolve('../src/utils/index.js'), {
    namedExports: { logger: { info: (a, m) => logs.push(m), warn: (a, m) => logs.push(m), error() {} },
      notifyAll: async () => ({ total: 0 }) },
  });
  // The Dec 1 state: a fresh calendar month's row already pulled up to the old
  // cycle's total by the mechanism under test.
  table.set('odds|2026-12', { provider: 'odds', month: '2026-12', used: 19255, budget: BUDGET, by_sport: { NFL: 19255 } });
  mod = await import('../src/agents/odds/index.js');
});
after(() => { mock.timers.reset(); global.fetch = realFetch; mock.reset(); });

// ── 0. The pure helpers ────────────────────────────────────────
test('cycleFrame: the override seeds the start, the anniversary clamps, and no start means calendar', () => {
  const { cycleFrame } = mod;
  const dec3 = new Date(DEC3);
  // Override day 2, seen on Dec 3, nothing observed yet → seeded to Dec 2.
  const o = cycleFrame(dec3, null, 2);
  assert.equal(o.cycleStart, '2026-12-02T00:00:00.000Z');
  assert.equal(o.cycleEnd, '2027-01-02T00:00:00.000Z');
  assert.deepEqual([o.cycleDay, o.cycleDays, o.cycleSource], [2, 31, 'override']);
  assert.ok(Math.abs(o.frac - 1.625 / 31) < 1e-9, `frac ${o.frac}`);
  // An observed start wins over the override outright: it is the start AND
  // the anniversary (here both say the 2nd; the disagreeing case is test 8).
  const ob = cycleFrame(dec3, RESET_AT, 2);
  assert.equal(ob.cycleStart, RESET_AT);
  assert.equal(ob.cycleEnd, '2027-01-02T03:11:40.000Z');
  assert.deepEqual([ob.cycleDay, ob.cycleDays, ob.cycleSource], [2, 31, 'observed']);
  // Jan 30 → Feb 28: the anniversary is clamped to the month's length.
  const c = cycleFrame(new Date('2027-02-10T12:00:00Z'), '2027-01-30T05:00:00.000Z', null);
  assert.equal(c.cycleEnd, '2027-02-28T05:00:00.000Z');
  assert.equal(c.cycleDays, 29);
  assert.equal(c.cycleDay, 12);
  // Nothing known → the calendar frame, and every cycle field is null so
  // "unknown" can never print as a day count.
  const k = cycleFrame(dec3, null, null);
  assert.deepEqual([k.cycleStart, k.cycleEnd, k.cycleDay, k.cycleDays, k.cycleSource], [null, null, null, null, 'calendar']);
  assert.ok(Math.abs(k.frac - (2 + 15 / 24) / 31) < 1e-9, `calendar frac ${k.frac}`);
  // A junk override (0, 29, '2') is no override.
  assert.equal(cycleFrame(dec3, null, 29).cycleSource, 'calendar');
  assert.equal(cycleFrame(dec3, null, 0).cycleSource, 'calendar');
  assert.equal(cycleFrame(dec3, null, '2').cycleSource, 'calendar');
  // Past the end the frame rolls to the most recent anniversary and says it
  // is assumed — never frozen at frac 1 (see the roll-forward test below).
  const late = cycleFrame(new Date('2027-01-10T00:00:00Z'), RESET_AT, null);
  assert.equal(late.cycleStart, '2027-01-02T03:11:40.000Z');
  assert.equal(late.overdue, true);
  assert.ok(late.frac < 1);
  // The clamp floor: the first hours of a cycle are 2%, never 0.
  assert.equal(cycleFrame(new Date(RESET_AT), RESET_AT, null).frac, 0.02);
});

test('isCycleReset: only a header jump past 10% of the budget, never the first header', () => {
  const { isCycleReset, RESET_JUMP_FRAC } = mod;
  assert.equal(RESET_JUMP_FRAC, 0.10);
  assert.equal(isCycleReset(745, 17706, BUDGET), true, 'the Dec 2 jump');
  assert.equal(isCycleReset(745, 2245, BUDGET), false, '+1500 is jitter, not a reset');
  assert.equal(isCycleReset(745, 2745, BUDGET), false, 'exactly the threshold is not past it');
  assert.equal(isCycleReset(745, 2746, BUDGET), true);
  assert.equal(isCycleReset(null, 17706, BUDGET), false, 'the first-ever header records, never detects');
  assert.equal(isCycleReset(17706, 17000, BUDGET), false, 'spend goes down');
  assert.equal(isCycleReset(17706, null, BUDGET), false);
});

// ── 1. The header is the truth: the pull-up is gone ────────────
test('a header makes used = budget − remaining even when the local counter is higher', async () => {
  hdr = { remaining: '17706', used: '2294', last: '3' };
  const r = await mod.default.run();
  const b = mod.getOddsBudget();
  // Restoring `budget.used = Math.max(budget.used, Math.round(used))` leaves
  // this at 19255+ and fails here.
  assert.equal(b.used, 2294, `used must be 20000 − 17706, got ${b.used}`);
  assert.equal(b.remaining, 17706);
  assert.equal(b.source, 'header');
  assert.equal(b.used + b.remaining, BUDGET);
  // The first-ever header records and never detects: the cycle is still
  // unknown, the month row still calendar-keyed, and the summary says so.
  assert.equal(b.cycleStart, null);
  assert.equal(b.cycleSource, 'calendar');
  assert.equal(b.month, '2026-12');
  assert.equal(b.lastRemaining, 17706);
  assert.equal(b.lastHeaderAt, RESET_AT);
  assert.match(r.summary, /credits 2294\/20000 \(17706 left, header\)/);
  assert.match(r.summary, /· cycle: unknown ·/);
  assert.equal(r.data.cycleReset, false);
  assert.equal(r.data.budget.used, 2294);
  // The drift between the pulled-up counter and the API was logged once.
  assert.equal(logs.filter((m) => /header wins/.test(m)).length, 1, 'drift logged once per run, not once per call');
  // The month row carries the header's number, numbers-only.
  const m = lastWrite('odds');
  assert.equal(m.month, '2026-12');
  assert.equal(m.used, 2294);
  for (const v of Object.values(m.by_sport)) assert.equal(typeof v, 'number');
});

// ── 2. No header: our counter, and never zero remaining ────────
test('without a header the local counter stands, remaining derives from it, and source says local', () => {
  const before = mod.getOddsBudget();
  spend('NBA', null);                                  // a non-200: real headers object, nothing on it
  let b = mod.getOddsBudget();
  assert.equal(b.used, before.used + 3, 'no x-requests-last → 3 credits');
  assert.equal(b.remaining, BUDGET - b.used, 'derived, not zeroed (D10)');
  assert.ok(b.remaining > 0);
  assert.equal(b.source, 'local');
  spend('NBA', { last: '5' });                         // a cost but no remaining
  b = mod.getOddsBudget();
  assert.equal(b.used, before.used + 8);
  assert.equal(b.remaining, BUDGET - b.used);
  assert.equal(b.source, 'local');
  assert.equal(b.lastRemaining, 17706, 'the last HEADER value is untouched by local spend');
});

// ── 3. Reset detection ─────────────────────────────────────────
test('a sub-threshold rise in remaining does not start a cycle', () => {
  spend('NFL', { remaining: '19300', last: '3' });     // +1594 over 17706: parallel consumers, rounding
  const b = mod.getOddsBudget();
  assert.equal(b.used, 700);
  assert.equal(b.cycleStart, null);
  assert.equal(b.month, '2026-12');
  assert.equal(b.lastRemaining, 19300);
});

test('a jump past the threshold starts a cycle: start stamped, counters zeroed, month row re-keyed', () => {
  spend('NFL', { remaining: '745', last: '3' });       // the old cycle's last reading
  assert.equal(mod.getOddsBudget().used, 19255);
  assert.equal(mod.getOddsBudget().lastRemaining, 745);
  spend('NFL', { remaining: '17706', used: '2294', last: '3' });
  const b = mod.getOddsBudget();
  assert.equal(b.cycleStart, RESET_AT);
  assert.equal(b.cycleEnd, '2027-01-02T03:11:40.000Z');
  assert.equal(b.cycleSource, 'observed');
  assert.deepEqual([b.cycleDay, b.cycleDays], [1, 31]);
  assert.equal(b.month, '2026-12-02', 'the month row is keyed by the cycle start');
  assert.equal(b.used, 2294);
  assert.deepEqual(b.bySport, {}, 'per-sport counters restart with the cycle');
  assert.equal(b.remaining, 17706);
  assert.equal(b.source, 'header');
  assert.equal(logs.filter((m) => /billing cycle reset detected/.test(m)).length, 1);
});

// ── 4. Persistence: `_cycle` on the sentinel, split at read ────
test('the sentinel carries _cycle, the month row carries credits only, and the run reports the reset', async () => {
  hdr = { remaining: '17700', used: '2300', last: '3' };
  const r = await mod.default.run();
  assert.equal(r.data.cycleReset, true, 'detected between runs → reported by the next run, once');
  assert.match(r.summary, /· cycle d1\/31 \(from 2026-12-02\) \(reset detected\) ·/);
  assert.match(r.summary, /credits 2300\/20000 \(17700 left, header\)/);
  const s = lastWrite('odds-season');
  assert.equal(s.month, 'state');
  assert.equal(s.by_sport._cycle.start, RESET_AT);
  assert.equal(s.by_sport._cycle.lastRemaining, 17700);
  assert.equal(s.by_sport._cycle.lastSeenAt, RESET_AT);
  assert.deepEqual(s.by_sport._cycle.resets, [RESET_AT]);
  // Every other key is a sport's season state; `_cycle` is the ONLY non-sport.
  for (const [k, v] of Object.entries(s.by_sport)) {
    if (k === '_cycle') continue;
    assert.ok(k in SPORTS, `${k} is not a sport`);
    assert.equal(typeof v.in, 'boolean', `${k} is season state`);
  }
  const m = lastWrite('odds');
  assert.equal(m.month, '2026-12-02');
  assert.equal(m.used, 2300);
  assert.equal('_cycle' in m.by_sport, false);
  for (const v of Object.values(m.by_sport)) assert.equal(typeof v, 'number', 'the month row carries credits only');
  assert.equal(table.has('odds|2026-12'), true, 'the calendar row from before the reset is left alone');
  const again = await mod.default.run();
  assert.equal(again.data.cycleReset, false, 'reported once');
  assert.doesNotMatch(again.summary, /reset detected/);
});

// ── 5. The governor measures against the cycle ─────────────────
test('paceMult: under the cycle pace is no throttle, 19255 on cycle day 2 is ×4', async () => {
  mock.timers.setTime(Date.parse(DEC3));               // cycle day 2 of 31, frac ≈ 0.048 → target ≈ 962
  spend('NFL', { remaining: '19300', last: '3' });     // used 700, +1600: no reset
  assert.equal(mod.getOddsBudget().cycleStart, RESET_AT);
  hdr = { remaining: '19297', used: '703', last: '3' };
  let r = await mod.default.run();
  assert.doesNotMatch(r.summary, /\(throttle ×/, `700 of a 962 target must not throttle: ${r.summary}`);
  assert.match(r.summary, /· cycle d2\/31 \(from 2026-12-02\) ·/);
  const b = mod.getOddsBudget();
  assert.deepEqual([b.cycleDay, b.cycleDays, b.dayOfMonth, b.daysInMonth], [2, 31, 3, 31]);
  assert.equal(b.monthPct, 6.5, 'pace fields are against the cycle (2/31), the calendar fields keep their names');
  assert.equal(b.perDay, 351.5);
  // The pre-fix number on the same day: 19255 spent, ×4.
  spend('NFL', { remaining: '745', last: '3' });
  r = await mod.default.run();
  assert.match(r.summary, /\(throttle ×4\)/);
  // The projection is over the cycle's length, and paceRatio is a tile, not
  // an alarm: nothing here is gated on it.
  assert.equal(mod.getOddsBudget().projectedMonthly, Math.round((mod.getOddsBudget().used / 2) * 31));
});

// ── 6. A restart reads the cycle back ──────────────────────────
test('a fresh process restores start and lastRemaining from the sentinel and keeps _cycle out of the season state', async () => {
  const seasonBefore = (() => { const { _cycle, ...rest } = table.get('odds-season|state').by_sport; return rest; })();
  const lastRem = table.get('odds-season|state').by_sport._cycle.lastRemaining;
  mod = await fresh();
  hdr = null;                                          // no header this run: what was restored is what shows
  const r = await mod.default.run();
  const b = mod.getOddsBudget();
  assert.equal(b.cycleStart, RESET_AT, 'restored from _cycle.start');
  assert.equal(b.lastRemaining, lastRem, 'restored from _cycle.lastRemaining');
  assert.equal(b.month, '2026-12-02', 'the mid-cycle row was found by its cycle key');
  assert.equal(b.cycleSource, 'observed');
  assert.match(r.summary, /· cycle d2\/31 \(from 2026-12-02\) ·/);
  assert.equal(b.source, 'local', 'no header yet in this process');
  // The season state round-tripped without the blob, and the blob is still
  // written exactly once.
  const s = lastWrite('odds-season');
  const { _cycle, ...season } = s.by_sport;
  assert.deepEqual(Object.keys(season).sort(), Object.keys(seasonBefore).sort());
  assert.equal(_cycle.start, RESET_AT);
  assert.equal(Object.keys(s.by_sport).filter((k) => k === '_cycle').length, 1);
  assert.equal(mod.getOddsCeilings().season._cycle, undefined, 'no verdict for a key that is not a sport');
});

test('a malformed _cycle blob falls back to defaults rather than seeding a cycle', async () => {
  const row = table.get('odds-season|state');
  row.by_sport._cycle = { start: 'yesterday-ish', lastRemaining: '745' };
  mod = await fresh();
  await mod.default.run();
  const b = mod.getOddsBudget();
  assert.equal(b.cycleStart, null);
  assert.equal(b.lastRemaining, null);
  assert.equal(b.cycleSource, 'calendar');
  assert.equal(b.month, '2026-12', 'unknown cycle → calendar key');
});

// ── 7. The override, and the calendar fallback without the pull-up ──
test('ODDS_CYCLE_RESET_DAY seeds the cycle on deploy day; unset, the calendar frame has the correct used', async (t) => {
  table.set('odds-season|state', { provider: 'odds-season', month: 'state', used: 0, budget: 0, by_sport: {} });
  table.set('odds|2026-12', { provider: 'odds', month: '2026-12', used: 19255, budget: BUDGET, by_sport: { NFL: 19255 } });
  // Unset: calendar day 3, used pulled from the header, no throttle.
  mod = await fresh();
  hdr = { remaining: '19300', used: '700', last: '3' };
  let r = await mod.default.run();                     // the pre-fix path: 19255 → ×4 and nothing corrects it
  assert.equal(mod.getOddsBudget().used, 700);
  assert.match(r.summary, /· cycle: unknown ·/);
  r = await mod.default.run();
  assert.doesNotMatch(r.summary, /\(throttle ×/, `700 on calendar day 3 (target ≈1706) must not throttle: ${r.summary}`);
  assert.equal(mod.getOddsBudget().cycleSource, 'calendar');
  assert.equal(mod.getOddsBudget().cycleResetDay, null);
  // Set to 2 (the mocked-config idiom: the agent reads `oddsApi.cycleResetDay ?? null`).
  cfg.oddsApi.cycleResetDay = 2;
  t.after(() => { delete cfg.oddsApi.cycleResetDay; });
  mod = await fresh();
  r = await mod.default.run();
  const b = mod.getOddsBudget();
  assert.equal(b.cycleSource, 'override');
  assert.equal(b.cycleStart, '2026-12-02T00:00:00.000Z');
  assert.equal(b.cycleResetDay, 2);
  assert.deepEqual([b.cycleDay, b.cycleDays], [2, 31]);
  assert.equal(b.month, '2026-12-02', 'the month row is keyed by the seeded start');
  assert.match(r.summary, /· cycle d2\/31 \(from 2026-12-02\) ·/);
  assert.equal(lastWrite('odds-season').by_sport._cycle.start, null, 'seeded is not observed: nothing is stamped until a reset is seen');
});

// ── 8. Review fixes ────────────────────────────────────────────
// The sentinel/month rows are reset per test here; each starts a fresh process.
const resetTable = () => {
  table.clear(); writes.length = 0; logs.length = 0;
  table.set('odds-season|state', { provider: 'odds-season', month: 'state', used: 0, budget: 0, by_sport: {} });
};

test('an observed reset is the anniversary; ODDS_CYCLE_RESET_DAY disagreeing is warned once, not obeyed', async (t) => {
  resetTable();
  mock.timers.setTime(Date.parse(RESET_AT));           // Dec 2
  cfg.oddsApi.cycleResetDay = 3;                       // the operator is off by one
  t.after(() => { delete cfg.oddsApi.cycleResetDay; });
  mod = await fresh();
  hdr = null;
  await mod.default.run();
  // Pure: override 3 with a start observed on the 2nd is a 31-day cycle to
  // Jan 2, not a 1-day cycle to Dec 3.
  const f = mod.cycleFrame(new Date(DEC3), RESET_AT, 3);
  assert.equal(f.cycleEnd, '2027-01-02T03:11:40.000Z');
  assert.equal(f.cycleDays, 31);
  assert.equal(f.overdue, false);
  // The seeded frame (no observed start) still comes from the override.
  assert.equal(mod.getOddsBudget().cycleSource, 'override');
  assert.equal(mod.getOddsBudget().cycleStart, '2026-11-03T00:00:00.000Z');
  // Through the agent: the old cycle's last reading, then the jump on Dec 2.
  spend('NFL', { remaining: '745', last: '3' });
  spend('NFL', { remaining: '17706', used: '2294', last: '3' });
  const b = mod.getOddsBudget();
  assert.equal(b.cycleStart, RESET_AT);
  assert.equal(b.cycleSource, 'observed');
  assert.equal(b.cycleEnd, '2027-01-02T03:11:40.000Z', 'the anniversary is the observed day, not the override');
  assert.deepEqual([b.cycleDay, b.cycleDays], [1, 31]);
  assert.equal(b.cycleResetDay, 3, 'the override is still published as configured');
  // Dec 3, 19255 spent would be ×4 — and with the truncated frame frac was 1
  // and nothing throttled. Here frac is ~2/31 and the governor sees it.
  mock.timers.setTime(Date.parse(DEC3));
  assert.ok(mod.cycleFrame(new Date(), b.cycleStart, 3).frac < 0.1);
  const warns = logs.filter((m) => /ODDS_CYCLE_RESET_DAY=3/.test(m) && /day 2/.test(m));
  assert.equal(warns.length, 1, `one warn naming the env var and both days: ${JSON.stringify(logs)}`);
  spend('NFL', { remaining: '745', last: '3' });
  spend('NFL', { remaining: '17706', last: '3' });      // a second reset in the same process
  assert.equal(logs.filter((m) => /ODDS_CYCLE_RESET_DAY=3/.test(m)).length, 1, 'once per process');
});

test('a transient sentinel read failure neither destroys the stored cycle nor flips it loaded', async () => {
  resetTable();
  mock.timers.setTime(Date.parse(DEC3));
  table.get('odds-season|state').by_sport = {
    NFL: { first: '2026-11-01', last: '2026-12-02', in: true, quiet: 0, obs: '2026-12-02' },
    _cycle: { start: RESET_AT, lastRemaining: 17706, lastSeenAt: RESET_AT, resets: [RESET_AT] },
  };
  mod = await fresh();
  hdr = null;
  selectFails = 1;                                     // the boot-time sentinel read throws
  let r = await mod.default.run();
  assert.equal(selectFails, 0);
  assert.equal(mod.getOddsBudget().cycleStart, null, 'unknown this run — never invented');
  assert.match(r.summary, /· cycle: unknown ·/);
  assert.equal(lastWrite('odds-season'), undefined, 'the sentinel is NOT written until a read succeeds');
  assert.equal(table.get('odds-season|state').by_sport._cycle.start, RESET_AT, 'the stored start survives');
  assert.ok(logs.some((m) => /season sentinel read failed/.test(m)));
  assert.ok(lastWrite('odds'), 'the month row (the one that matters) is still written');
  // Next run: the read succeeds and the stored state is what is loaded.
  r = await mod.default.run();
  const b = mod.getOddsBudget();
  assert.equal(b.cycleStart, RESET_AT, 'restored on the retried read');
  assert.equal(b.lastRemaining, 17706);
  assert.equal(b.month, '2026-12-02');
  assert.match(r.summary, /· cycle d2\/31 \(from 2026-12-02\) ·/);
  const s = lastWrite('odds-season');
  assert.equal(s.by_sport._cycle.start, RESET_AT, 'and written back intact');
  assert.equal(s.by_sport.NFL.first, '2026-11-01', 'the season clock survives too');
  // A later header seen while the read was failing is not lost to the merge.
  mod = await fresh();
  selectFails = 1;
  await mod.default.run();
  spend('NFL', { remaining: '17000', last: '3' });     // seen on defaults, Dec 3
  await mod.default.run();
  assert.equal(mod.getOddsBudget().cycleStart, RESET_AT);
  assert.equal(mod.getOddsBudget().lastRemaining, 17000, 'the live header (newer) wins over the stored one');
});

test('a missed reset rolls the frame to the most recent anniversary instead of freezing overdue', async () => {
  resetTable();
  const { cycleFrame } = mod;
  const NOV2 = '2026-11-02T03:11:40.000Z';
  const DEC5 = '2026-12-05T12:00:00.000Z';
  // Pure: start Nov 2, now Dec 5, no reset observed → the frame is Dec 2 → Jan 2.
  const f = cycleFrame(new Date(DEC5), NOV2, null);
  assert.equal(f.cycleStart, '2026-12-02T03:11:40.000Z');
  assert.equal(f.cycleEnd, '2027-01-02T03:11:40.000Z');
  assert.deepEqual([f.cycleDay, f.cycleDays], [4, 31]);
  assert.equal(f.overdue, true, 'the frame is assumed, and says so');
  assert.ok(Math.abs(f.frac - (3 + (12 - 3.194444) / 24) / 31) < 1e-6, `frac ${f.frac}`);
  // Several anniversaries missed: still the most recent one, and clamped.
  const g = cycleFrame(new Date('2027-03-01T00:00:00Z'), '2026-11-30T05:00:00.000Z', null);
  assert.equal(g.cycleStart, '2027-02-28T05:00:00.000Z');
  assert.equal(g.cycleEnd, '2027-03-30T05:00:00.000Z');
  // Through the agent: the sentinel says Nov 2, the clock says Dec 5, and no
  // header has shown a jump (the November cycle spent under 10%).
  mock.timers.setTime(Date.parse(DEC5));
  table.get('odds-season|state').by_sport._cycle = { start: NOV2, lastRemaining: 18500, lastSeenAt: '2026-12-01T00:00:00.000Z', resets: [NOV2] };
  table.set('odds|2026-11-02', { provider: 'odds', month: '2026-11-02', used: 1500, budget: BUDGET, by_sport: { NFL: 1500 } });
  mod = await fresh();
  hdr = null;
  const r = await mod.default.run();
  const b = mod.getOddsBudget();
  assert.equal(b.cycleStart, '2026-12-02T03:11:40.000Z');
  assert.deepEqual([b.cycleDay, b.cycleDays], [4, 31]);
  assert.equal(b.month, '2026-12-02', 'a new row key — the November row is left alone');
  assert.equal(table.get('odds|2026-11-02').used, 1500);
  assert.deepEqual(b.bySport, { NFL: 3, NBA: 3 }, 'per-sport counters start over with the rolled frame: this run\'s spend only, not November\'s 1500');
  assert.match(r.summary, /· cycle d4\/31 \(from 2026-12-02\), anniversary assumed — no reset seen ·/);
  assert.equal(lastWrite('odds-season').by_sport._cycle.start, NOV2, 'the OBSERVED start is not rewritten: the roll is derived, a reset is observed');
  // When the API's reset finally shows as a jump, the observed start takes over.
  spend('NFL', { remaining: '745', last: '3' });
  spend('NFL', { remaining: '19000', last: '3' });
  assert.equal(mod.getOddsBudget().cycleStart, DEC5);
  assert.equal(mod.getOddsBudget().cycleEnd, '2027-01-05T12:00:00.000Z');
});
