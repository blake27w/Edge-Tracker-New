// ══════════════════════════════════════════════════════════════
// A dedupe key is recorded when its monitor_scores row LANDS, not when the
// row is built — so a rejected batch is rebuilt and re-attempted next run.
//
// The companion of monitor-scores-write-honesty.test.js, which pins that a
// rejected batch is REPORTED. This pins what happens on the run after: before
// D115 both agents added `game|market|side` to an in-memory Set while building
// the row, so the rejected rows' keys stayed set, the next run built nothing,
// reported `written 0, lost 0`, and the orchestrator cleared the block — the
// unrun `price numeric` DDL read as fixed while every play since 2026-11-10
// was still being dropped.
//
// Three consecutive runs per agent, one process (module state persists across
// run() calls, as it does in the orchestrator):
//
//  1. REJECTED — `written 0, lost 1`, blocked. Nothing is recorded as landed.
//  2. LANDED   — the SAME key is inserted; `written 1, lost 0`, `retried 1`
//                (a self-heal is visible in `data`), no blocked.
//  3. QUIET    — no monitor_scores insert at all; `written 0, lost 0`.
//
// And across the three signal runs exactly ONE notification: `alerted` is the
// notification dedupe and stays marked at build time on purpose — the SMS
// already went, a rejected row must not re-send it. The DB dedupe is a
// separate set, which is the point of the change.
//
// The pre-read is bounded to the slate (`in.game_id`) and to status
// pending|win|loss|push (a graded row on a game still on the slate suppresses
// a rebuild too; an `expired` row never does — a rescheduled game carries one
// beside a legitimately fresh play); when it throws, the run still writes
// (memory-only dedupe, warned once). A read that
// comes back with exactly PREREAD_LIMIT rows (PostgREST's max-rows clamp)
// warns once per process and still writes. And public-fade dedupes within a
// batch: two identical splits rows build one monitor_scores row.
// ══════════════════════════════════════════════════════════════
import { test, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';

const HOME = 'Boston Celtics', AWAY = 'Miami Heat';
const GAME_ID = 'g-nba-1';
const game = {
  sport: 'NBA', game_id: GAME_ID, home: HOME, away: AWAY,
  commence_time: '2026-11-07T23:00:00Z',
  books: {
    dk: { label: 'DK', markets: { [`h2h:${HOME}`]: { price: 120 }, [`h2h:${AWAY}`]: { price: -140 } } },
    fd: { label: 'FD', markets: { [`h2h:${HOME}`]: { price: 131 }, [`h2h:${AWAY}`]: { price: -151 } } },
  },
};
const intel = {
  splits: [{ sport: 'NBA', game_id: GAME_ID, market: 'ml', side: HOME, bets_pct: 78, handle_pct: 60, divergence: -18, rlm: true }],
  sharp: [{ game_id: GAME_ID, market: 'h2h', side: HOME, detail: 'steam: 3 books moved +120 → +131' }],
  weather: [], injuries: [], schedule: [], mlbContext: [], umpire: [], lineup: [], bullpenFatigue: [],
};
// A second game, added to the slate only for the final (select-throws) run so
// each agent has a never-seen key to write while the pre-read is down.
const HOME2 = 'Denver Nuggets', AWAY2 = 'Utah Jazz';
const GAME_ID2 = 'g-nba-2';
const game2 = {
  sport: 'NBA', game_id: GAME_ID2, home: HOME2, away: AWAY2,
  commence_time: '2026-11-07T23:30:00Z',
  books: {
    dk: { label: 'DK', markets: { [`h2h:${HOME2}`]: { price: 110 }, [`h2h:${AWAY2}`]: { price: -130 } } },
    fd: { label: 'FD', markets: { [`h2h:${HOME2}`]: { price: 115 }, [`h2h:${AWAY2}`]: { price: -135 } } },
  },
};
const intel2 = {
  splits: [{ sport: 'NBA', game_id: GAME_ID2, market: 'ml', side: HOME2, bets_pct: 80, handle_pct: 62, divergence: -18, rlm: true }],
  sharp: [{ game_id: GAME_ID2, market: 'h2h', side: HOME2, detail: 'steam: 3 books moved +110 → +115' }],
  weather: [], injuries: [], schedule: [], mlbContext: [], umpire: [], lineup: [], bullpenFatigue: [],
};
const intelById = { [GAME_ID]: intel, [GAME_ID2]: intel2 };

const REJECTION = 'insert monitor_scores: invalid input syntax for type integer: "125.5"';
const SIGNAL_KEY = `${GAME_ID}|ml|${HOME}`;
const FADE_KEY = `${GAME_ID}|ml|${AWAY}`;

const slate = [game];
const dbState = { rejectNext: false, selectThrows: false, insertReturns: null, selectPad: 0 };
const inserts = [];   // { table, rows }
const selects = [];   // { table, columns, opts }
// What the table holds: rows a landed insert put there, plus `foreign` rows
// another writer left. The select mock honours `match` and `in` the way
// PostgREST would, so a read sees exactly what the DB would show it.
const landed = [];
const foreign = [];
const logs = { info: [], warn: [], error: [] };
let notifications = 0;
let signal, fade;
const sig = [], fd = [];

before(async () => {
  mock.module(import.meta.resolve('../src/db/index.js'), {
    defaultExport: {
      async select(table, columns, opts) {
        selects.push({ table, columns, opts });
        if (dbState.selectThrows) throw new Error('select monitor_scores: canceling statement due to statement timeout');
        if (table !== 'monitor_scores') return [];
        const out = [...landed, ...foreign]
          .filter((r) => Object.entries(opts.match || {}).every(([k, v]) => r[k] === v))
          .filter((r) => Object.entries(opts.in || {}).every(([k, vals]) => vals.includes(r[k])))
          .map(({ game_id, market, side }) => ({ game_id, market, side }));
        // Padding rows stand in for a clamped read: keys on no slate game, so
        // they suppress nothing — only the count matters.
        for (let i = out.length; i < dbState.selectPad; i++) out.push({ game_id: `pad-${i}`, market: 'ml', side: 'x' });
        return out;
      },
      async insert(table, rows) {
        inserts.push({ table, rows });
        if (table === 'monitor_scores' && dbState.rejectNext) throw new Error(REJECTION);
        if (table === 'monitor_scores') landed.push(...rows);
        return dbState.insertReturns || { data: [], count: Array.isArray(rows) ? rows.length : 1 };
      },
    },
  });
  mock.module(import.meta.resolve('../src/store/index.js'), {
    namedExports: {
      getGames: () => slate,
      getIntel: (k) => (k === 'splits' ? slate.flatMap((g) => intelById[g.game_id].splits) : []),
      signalsForGame: (id) => intelById[id],
      getPower: () => ({}),
      getPredMarket: () => null,
      getBacktest: () => null,
      getNflTotals: () => null,
      getNflPace: () => null,
      setPlays: () => {},
      setFadePlays: () => {},
    },
  });
  mock.module(import.meta.resolve('../src/utils/index.js'), {
    namedExports: {
      logger: {
        info: (...a) => logs.info.push(a.join(' ')),
        warn: (...a) => logs.warn.push(a.join(' ')),
        error: (...a) => logs.error.push(a.join(' ')),
      },
      notifyAll: async () => { notifications++; return { total: 0, email: true, sms: false }; },
    },
  });
  signal = (await import('../src/agents/signal-engine/index.js')).default;
  fade = (await import('../src/agents/public-fade/index.js')).default;

  // Run 1: the batch is rejected.
  dbState.rejectNext = true;
  sig.push(await signal.run()); fd.push(await fade.run());
  // Run 2: the DDL has been pasted; the same rows land.
  dbState.rejectNext = false;
  sig.push(await signal.run()); fd.push(await fade.run());
  // Run 3: nothing is owed.
  sig.push(await signal.run()); fd.push(await fade.run());
});
after(() => mock.reset());

const msInserts = () => inserts.filter((i) => i.table === 'monitor_scores');
const keyOf = (r) => `${r.game_id}|${r.market}|${r.side}`;

test('run 1: a rejected batch is reported as lost and blocked, in both agents', () => {
  assert.equal(sig[0].data.written, 0); assert.equal(sig[0].data.lost, 1);
  assert.equal(fd[0].data.written, 0); assert.equal(fd[0].data.lost, 1);
  assert.equal(typeof sig[0].blocked, 'string', 'signal-engine landed none of what it built');
  assert.equal(typeof fd[0].blocked, 'string', 'public-fade landed none of what it built');
  assert.equal(sig[0].data.retried, 0, 'the first attempt is not a retry');
  assert.equal(fd[0].data.retried, 0, 'the first attempt is not a retry');
});

test('run 2: the SAME key is rebuilt and inserted; written 1, lost 0, retried 1, no blocked', () => {
  const ms = msInserts();
  assert.equal(ms.length, 4, 'two rejected inserts, then two landed — nothing in run 3');
  // The rows sent in run 2 carry the keys rejected in run 1.
  assert.deepEqual(ms[2].rows.map(keyOf), [SIGNAL_KEY], 'signal-engine re-attempts the rejected play');
  assert.deepEqual(ms[3].rows.map(keyOf), [FADE_KEY], 'public-fade re-attempts the rejected fade');
  assert.deepEqual(ms[0].rows.map(keyOf), ms[2].rows.map(keyOf), 'run 2 sends what run 1 lost');
  assert.deepEqual(ms[1].rows.map(keyOf), ms[3].rows.map(keyOf), 'run 2 sends what run 1 lost');
  assert.equal(sig[1].data.written, 1); assert.equal(sig[1].data.lost, 0); assert.equal(sig[1].data.retried, 1);
  assert.equal(fd[1].data.written, 1); assert.equal(fd[1].data.lost, 0); assert.equal(fd[1].data.retried, 1);
  assert.equal(sig[1].blocked, undefined, 'a run that writes clears the block');
  assert.equal(fd[1].blocked, undefined, 'a run that writes clears the block');
  // The honesty summaries are untouched: the parens still read built vs landed.
  assert.match(sig[0].summary, /\(1 new, 0 written, 1 lost\)/);
  assert.match(sig[1].summary, /\(0 new, 1 written\)/, 'the alert was new in run 1; the row landed in run 2');
  assert.match(fd[0].summary, /1 new → grading: 0 written, 1 lost/);
  assert.match(fd[1].summary, /1 new → grading: 1 written\)/);
  assert.ok(!/retried/.test(sig[1].summary) && !/retried/.test(fd[1].summary), '`retried` lives in data, never in the summary');
});

test('run 3: nothing is owed — no monitor_scores insert, written 0, lost 0', () => {
  assert.equal(msInserts().length, 4, 'run 3 did not call insert on monitor_scores');
  assert.equal(sig[2].data.written, 0); assert.equal(sig[2].data.lost, 0); assert.equal(sig[2].blocked, undefined);
  assert.equal(fd[2].data.written, 0); assert.equal(fd[2].data.lost, 0); assert.equal(fd[2].blocked, undefined);
  assert.equal(sig[2].data.retried, 0); assert.equal(fd[2].data.retried, 0);
});

test('the notification dedupe is separate: one alert across the three signal runs', () => {
  assert.equal(notifications, 1, 'the SMS went in run 1; a rejected row must not re-send it, and a landed row must not either');
  assert.equal(sig[0].data.newAlerts, 1); assert.equal(sig[1].data.newAlerts, 0); assert.equal(sig[2].data.newAlerts, 0);
});

test('the pre-read is bounded to the slate and to pending|win|loss|push', () => {
  const ms = selects.filter((s) => s.table === 'monitor_scores');
  assert.ok(ms.length >= 2, 'both agents read before their first write');
  for (const s of ms) {
    assert.equal(s.opts.match?.status, undefined, 'a graded row on a slate game must seed the set too — no pending-only filter');
    assert.deepEqual(s.opts.in.status, ['pending', 'win', 'loss', 'push'], 'graded rows seed; an expired row on a rescheduled game must not');
    assert.deepEqual(s.opts.in.game_id, [GAME_ID], 'the read is keyed to the slate ids, not the whole table');
    assert.equal(s.opts.limit, 1000, 'the limit is PostgREST\'s default max-rows: anything above it is clamped silently');
  }
  // public-fade seeds from fade rows only, so a fade cannot be masked by a
  // signal-engine play on the same key.
  assert.ok(ms.some((s) => s.opts.match?.tier === 'FADE (obs)'), 'public-fade reads its own tier');
  assert.ok(ms.some((s) => s.opts.match?.tier === undefined), 'signal-engine reads every row on the slate');
  // Run 3 had nothing to persist, so there was nothing to read.
  assert.equal(ms.length, 4, 'the read runs only when there is a candidate not already known as landed');
});

test('a failed pre-read warns once and the run still writes', async () => {
  slate.push(game2);
  dbState.selectThrows = true;
  // Run 4: the read is down AND the batch is rejected — the warn fires once.
  dbState.rejectNext = true;
  const s4 = await signal.run();
  const f4 = await fade.run();
  assert.equal(s4.data.lost, 1); assert.equal(f4.data.lost, 1);
  const warned = () => logs.warn.filter((l) => /pending read failed/.test(l));
  assert.equal(warned().length, 2, 'one warn per agent — a failed read is not silent');
  // Run 5: the read is still down; the rejected rows are re-attempted and land.
  dbState.rejectNext = false;
  const before = msInserts().length;
  const s5 = await signal.run();
  const f5 = await fade.run();
  const ms = msInserts().slice(before);
  assert.equal(ms.length, 2, 'both agents wrote the new game while the read was down');
  assert.deepEqual(ms[0].rows.map(keyOf), [`${GAME_ID2}|ml|${HOME2}`]);
  assert.deepEqual(ms[1].rows.map(keyOf), [`${GAME_ID2}|ml|${AWAY2}`]);
  assert.equal(s5.data.written, 1); assert.equal(f5.data.written, 1);
  assert.equal(s5.data.retried, 1); assert.equal(f5.data.retried, 1);
  assert.equal(s5.blocked, undefined); assert.equal(f5.blocked, undefined);
  assert.equal(warned().length, 2, 'the read failure is said once per process, not once per run');
  assert.equal(notifications, 2, 'the new game alerted once, in run 4');
});

// Later slates. The split's public side defaults to HOME (the fixture above);
// signal-engine follows the steam onto HOME regardless, so a public side of
// AWAY puts BOTH agents on `game|ml|HOME` — the cross-talk fixture.
function mkGame(id, home, away, { publicSide = home } = {}) {
  intelById[id] = {
    splits: [{ sport: 'NBA', game_id: id, market: 'ml', side: publicSide, bets_pct: 80, handle_pct: 62, divergence: -18, rlm: true }],
    sharp: [{ game_id: id, market: 'h2h', side: home, detail: 'steam: 3 books moved +110 → +115' }],
    weather: [], injuries: [], schedule: [], mlbContext: [], umpire: [], lineup: [], bullpenFatigue: [],
  };
  return {
    sport: 'NBA', game_id: id, home, away, commence_time: '2026-11-07T23:30:00Z',
    books: {
      dk: { label: 'DK', markets: { [`h2h:${home}`]: { price: 110 }, [`h2h:${away}`]: { price: -130 } } },
      fd: { label: 'FD', markets: { [`h2h:${home}`]: { price: 115 }, [`h2h:${away}`]: { price: -135 } } },
    },
  };
}
const msReads = () => selects.filter((s) => s.table === 'monitor_scores');
const GAME_ID3 = 'g-nba-3', HOME3 = 'Phoenix Suns', AWAY3 = 'Dallas Mavericks';
const GAME_ID4 = 'g-nba-4', HOME4 = 'Golden State Warriors', AWAY4 = 'Sacramento Kings';
const GAME_ID5 = 'g-nba-5', HOME5 = 'LA Clippers', AWAY5 = 'Portland Trail Blazers';

test('the read comes back: rows the DB already holds are not re-written, unknown rows are, and the warn does not re-fire', async () => {
  dbState.selectThrows = false;
  slate.push(mkGame(GAME_ID3, HOME3, AWAY3), mkGame(GAME_ID4, HOME4, AWAY4));
  // Another writer (a previous process, say) already landed game 3's play and
  // fade. Neither agent has them in memory — only the recovered read knows.
  foreign.push(
    { game_id: GAME_ID3, market: 'ml', side: HOME3, tier: '1.5u', status: 'pending' },
    { game_id: GAME_ID3, market: 'ml', side: AWAY3, tier: 'FADE (obs)', status: 'pending' },
  );
  // And this insert answers without rows (the `returning: 'minimal'` shape):
  // the spec records the key for every row SENT on an insert that did not throw.
  dbState.insertReturns = { data: null, count: 0 };
  const warnedBefore = logs.warn.length;
  const before = msInserts().length, readsBefore = msReads().length;
  const s6 = await signal.run();
  const f6 = await fade.run();
  const ms = msInserts().slice(before);
  assert.equal(ms.length, 2, 'one insert per agent');
  assert.deepEqual(ms[0].rows.map(keyOf), [`${GAME_ID4}|ml|${HOME4}`], 'signal-engine wrote only the game the DB did not have');
  assert.deepEqual(ms[1].rows.map(keyOf), [`${GAME_ID4}|ml|${AWAY4}`], 'public-fade wrote only the game the DB did not have');
  for (const [name, r] of [['signal-engine', s6], ['public-fade', f6]]) {
    assert.equal(r.data.written, 1, name); assert.equal(r.data.lost, 0, name);
    assert.equal(r.data.retried, 0, `${name}: a first attempt, not a self-heal`);
    assert.equal(r.blocked, undefined, name);
  }
  assert.equal(logs.warn.length, warnedBefore, 'a read that succeeded has nothing to warn about — and the earlier failure is not repeated');
  const reads = msReads().slice(-2);
  assert.equal(msReads().length, readsBefore + 2, 'both agents read again now that they have a candidate');
  for (const r of reads) {
    assert.deepEqual(r.opts.in.game_id, [GAME_ID, GAME_ID2, GAME_ID3, GAME_ID4], 'the read names the whole current slate');
    assert.equal(r.opts.limit, 1000);
  }
  assert.equal(notifications, 4, 'games 3 and 4 alerted: the notification set is memory-only — a row in the DB is not an SMS that went');
});

test('an insert that answered with no rows still recorded its keys: the next run owes nothing and does not read', async () => {
  dbState.insertReturns = null;
  const insertsBefore = msInserts().length, readsBefore = msReads().length;
  const s7 = await signal.run();
  const f7 = await fade.run();
  assert.equal(msInserts().length, insertsBefore, 'nothing re-sent');
  assert.equal(msReads().length, readsBefore, 'every candidate was already known as landed, so there was nothing to read for');
  for (const [name, r] of [['signal-engine', s7], ['public-fade', f7]]) {
    assert.equal(r.data.written, 0, name); assert.equal(r.data.lost, 0, name); assert.equal(r.data.retried, 0, name);
    assert.equal(r.blocked, undefined, name);
  }
});

test('signal-engine and public-fade on the SAME key are separate sets: both land, neither masks the other, neither re-sends', async () => {
  slate.push(mkGame(GAME_ID5, HOME5, AWAY5, { publicSide: AWAY5 }));
  const key = `${GAME_ID5}|ml|${HOME5}`;
  const before = msInserts().length;
  const s8 = await signal.run();
  const f8 = await fade.run();
  const ms = msInserts().slice(before);
  assert.equal(ms.length, 2);
  assert.deepEqual(ms[0].rows.map(keyOf), [key], 'signal-engine follows the steam onto HOME');
  assert.deepEqual(ms[1].rows.map(keyOf), [key], 'public-fade fades the AWAY public onto HOME — the same key');
  assert.notEqual(ms[0].rows[0].tier, 'FADE (obs)', 'the play row carries a unit tier');
  assert.equal(ms[1].rows[0].tier, 'FADE (obs)', 'the fade row carries the fade tier');
  assert.equal(s8.data.written, 1); assert.equal(f8.data.written, 1);
  assert.equal(s8.data.lost, 0); assert.equal(f8.data.lost, 0);
  // public-fade read AFTER the signal row landed, keyed to its own tier, so
  // the pending play on the same key did not suppress the fade. (The reverse
  // is the pre-existing gap the spec notes and does not fix: signal-engine's
  // read has no tier filter, so a fade row landed FIRST would mask the play.)
  const fadeRead = msReads().filter((s) => s.opts.match?.tier === 'FADE (obs)').at(-1);
  assert.deepEqual(fadeRead.opts.in.game_id, [GAME_ID, GAME_ID2, GAME_ID3, GAME_ID4, GAME_ID5]);
  assert.equal(landed.filter((r) => keyOf(r) === key).length, 2, 'the table holds both rows');
  // Next run: each set holds its own copy of the key; nothing is re-sent.
  const s9 = await signal.run();
  const f9 = await fade.run();
  assert.equal(msInserts().length, before + 2, 'no third row for the shared key');
  assert.equal(s9.data.written + s9.data.lost + f9.data.written + f9.data.lost, 0);
  assert.equal(s9.blocked, undefined); assert.equal(f9.blocked, undefined);
});

// ── Review corrections to D115 ───────────────────────────────────
const GAME_ID6 = 'g-nba-6', HOME6 = 'Milwaukee Bucks', AWAY6 = 'Chicago Bulls';
const GAME_ID7 = 'g-nba-7', HOME7 = 'New York Knicks', AWAY7 = 'Brooklyn Nets';
const GAME_ID8 = 'g-nba-8', HOME8 = 'Memphis Grizzlies', AWAY8 = 'New Orleans Pelicans';
const GAME_ID9 = 'g-nba-9', HOME9 = 'Denver Nuggets', AWAY9 = 'Utah Jazz';
const GAME_ID10 = 'g-nba-10', HOME10 = 'Atlanta Hawks', AWAY10 = 'Orlando Magic';

test('public-fade dedupes within a batch: two identical splits rows build ONE monitor_scores row', async () => {
  const g6 = mkGame(GAME_ID6, HOME6, AWAY6);
  // public-splits has no dedupe of its own: the same split twice is ordinary output.
  intelById[GAME_ID6].splits.push({ ...intelById[GAME_ID6].splits[0] });
  slate.push(g6);
  const before = msInserts().length;
  await signal.run();
  const f = await fade.run();
  const fadeIns = msInserts().slice(before).filter((i) => i.rows[0].tier === 'FADE (obs)');
  assert.equal(fadeIns.length, 1, 'one fade insert');
  assert.deepEqual(fadeIns[0].rows.map(keyOf), [`${GAME_ID6}|ml|${AWAY6}`], 'the duplicate split collapsed to one row');
  assert.equal(f.data.written, 1); assert.equal(f.data.lost, 0); assert.equal(f.data.graded, 1);
  assert.equal(landed.filter((r) => keyOf(r) === `${GAME_ID6}|ml|${AWAY6}`).length, 1, 'the table holds one fade row for the key');
});

test('a GRADED row on a game still on the slate suppresses a rebuild: the seed is not pending-only', async () => {
  slate.push(mkGame(GAME_ID7, HOME7, AWAY7));
  // A previous process landed both rows and grading has already settled them;
  // the game is still inside the slate window (a restart in that gap).
  foreign.push(
    { game_id: GAME_ID7, market: 'ml', side: HOME7, tier: '1.5u', status: 'win' },
    { game_id: GAME_ID7, market: 'ml', side: AWAY7, tier: 'FADE (obs)', status: 'loss' },
  );
  const before = msInserts().length, readsBefore = msReads().length;
  const s = await signal.run();
  const f = await fade.run();
  assert.equal(msInserts().length, before, 'neither agent re-wrote the finished game');
  assert.equal(msReads().length, readsBefore + 2, 'both agents read — the candidate was unknown to memory');
  for (const [name, r] of [['signal-engine', s], ['public-fade', f]]) {
    assert.equal(r.data.written, 0, name); assert.equal(r.data.lost, 0, name); assert.equal(r.blocked, undefined, name);
  }
});

test('an EXPIRED row does not suppress a fresh play on a rescheduled game; a win row still does', async () => {
  // Game 9 was postponed: grading expired its old rows after EXPIRE_DAYS, and
  // now the same game_id is back on the slate with a fresh qualifying play and
  // fade. Game 10 is the control — a finished game still inside the slate
  // window, its rows graded. The select mock honours `in.status`, so what the
  // seed sees is exactly what PostgREST would show it.
  slate.push(mkGame(GAME_ID9, HOME9, AWAY9), mkGame(GAME_ID10, HOME10, AWAY10));
  foreign.push(
    { game_id: GAME_ID9, market: 'ml', side: HOME9, tier: '1.5u', status: 'expired' },
    { game_id: GAME_ID9, market: 'ml', side: AWAY9, tier: 'FADE (obs)', status: 'expired' },
    { game_id: GAME_ID10, market: 'ml', side: HOME10, tier: '1.5u', status: 'win' },
    { game_id: GAME_ID10, market: 'ml', side: AWAY10, tier: 'FADE (obs)', status: 'win' },
  );
  const before = msInserts().length;
  const s = await signal.run();
  const f = await fade.run();
  const ms = msInserts().slice(before);
  assert.equal(ms.length, 2, 'one insert per agent — the rescheduled game is rebuilt');
  assert.deepEqual(ms[0].rows.map(keyOf), [`${GAME_ID9}|ml|${HOME9}`], 'signal-engine wrote the rescheduled game only; the won game stayed suppressed');
  assert.deepEqual(ms[1].rows.map(keyOf), [`${GAME_ID9}|ml|${AWAY9}`], 'public-fade wrote the rescheduled game only; the won game stayed suppressed');
  for (const [name, r] of [['signal-engine', s], ['public-fade', f]]) {
    assert.equal(r.data.written, 1, name); assert.equal(r.data.lost, 0, name);
    assert.equal(r.data.retried, 0, `${name}: a first attempt, not a self-heal`);
    assert.equal(r.blocked, undefined, name);
  }
  assert.equal(landed.filter((r) => r.game_id === GAME_ID9).length, 2, 'the table now holds a fresh pending play and fade beside the expired rows');
  assert.equal(landed.filter((r) => r.game_id === GAME_ID10).length, 0, 'nothing new for the finished game');
});

test('a pre-read answered with exactly the limit warns once per process and still writes', async () => {
  slate.push(mkGame(GAME_ID8, HOME8, AWAY8));
  dbState.selectPad = 1000;
  const capped = () => logs.warn.filter((l) => /max-rows clamp/.test(l));
  assert.equal(capped().length, 0, 'no earlier read was clamped');
  // Run A: the batch is rejected, so the same candidate reads again in run B.
  dbState.rejectNext = true;
  const sA = await signal.run(); const fA = await fade.run();
  assert.equal(sA.data.lost, 1); assert.equal(fA.data.lost, 1);
  assert.equal(capped().length, 2, 'one warn per agent, naming the clamp');
  assert.match(capped()[0], /signal-engine pending read returned 1000 rows/);
  assert.match(capped()[1], /public-fade pending read returned 1000 rows/);
  assert.match(capped()[0], /dedupe coverage may be incomplete/);
  // Run B: still clamped; the insert is neither blocked nor skipped.
  dbState.rejectNext = false;
  const before = msInserts().length;
  const sB = await signal.run(); const fB = await fade.run();
  const ms = msInserts().slice(before);
  assert.equal(ms.length, 2, 'a clamped read never skips the insert');
  assert.deepEqual(ms[0].rows.map(keyOf), [`${GAME_ID8}|ml|${HOME8}`]);
  assert.deepEqual(ms[1].rows.map(keyOf), [`${GAME_ID8}|ml|${AWAY8}`]);
  assert.equal(sB.data.written, 1); assert.equal(fB.data.written, 1);
  assert.equal(capped().length, 2, 'the clamp is said once per process, not once per run');
  dbState.selectPad = 0;
});
