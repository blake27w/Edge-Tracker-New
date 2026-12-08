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
// The pre-read is bounded to the slate (`in.game_id`) and filtered to pending
// rows; when it throws, the run still writes (memory-only dedupe, warned once).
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
const dbState = { rejectNext: false, selectThrows: false };
const inserts = [];   // { table, rows }
const selects = [];   // { table, columns, opts }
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
        return [];
      },
      async insert(table, rows) {
        inserts.push({ table, rows });
        if (table === 'monitor_scores' && dbState.rejectNext) throw new Error(REJECTION);
        return { data: [], count: Array.isArray(rows) ? rows.length : 1 };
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

test('the pre-read is bounded to the slate and filtered to pending rows', () => {
  const ms = selects.filter((s) => s.table === 'monitor_scores');
  assert.ok(ms.length >= 2, 'both agents read before their first write');
  for (const s of ms) {
    assert.equal(s.opts.match.status, 'pending', 'only live (ungraded) rows seed the set');
    assert.deepEqual(s.opts.in.game_id, [GAME_ID], 'the read is keyed to the slate ids, not the whole table');
    assert.ok(s.opts.limit > 0);
  }
  // public-fade seeds from fade rows only, so a fade cannot be masked by a
  // signal-engine play on the same key.
  assert.ok(ms.some((s) => s.opts.match.tier === 'FADE (obs)'), 'public-fade reads its own tier');
  assert.ok(ms.some((s) => s.opts.match.tier === undefined), 'signal-engine reads pending plays');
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
