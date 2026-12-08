// ══════════════════════════════════════════════════════════════
// A restart must not re-write every current play and fade.
//
// Both dedupe sets live in module memory and are empty when the process comes
// up. Before D115 `public-fade` never read the DB at all, so every restart
// re-inserted every current fade into monitor_scores; `signal-engine` read the
// table but only to filter the write — the read never fed the set, and a
// throwing read fell through to memory-only silently. Now both seed their
// "landed" set from the rows the DB already holds for the slate (bounded
// `in.game_id`, status pending|win|loss|push — a row graded while the game is
// still on the 6h slate must suppress a rebuild too, but an `expired` row must
// not: a rescheduled game carries one beside a fresh play; the fade read keyed
// to its own tier), so the first run after a restart owes nothing and says so.
//
// A separate file on purpose: fresh module state IS the restart. The sibling
// after-landing test runs the same agents from an empty table.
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

// What the previous process left in monitor_scores for this slate: the
// signal-engine play on HOME (already graded — the game finished inside the
// slate window) and the fade on AWAY, still pending. Both must seed the sets.
const PENDING = [
  { game_id: GAME_ID, market: 'ml', side: HOME, tier: '1.5u', status: 'win' },
  { game_id: GAME_ID, market: 'ml', side: AWAY, tier: 'FADE (obs)', status: 'pending' },
];

// A second game, for the slate that changes after the first run.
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
const slate = [game];
// The splits store, separate from the slate: a game that has left getGames()
// can still have its split here for a while.
const splitsStore = [...intel.splits];
const dbState = { selectThrows: false };
let signal, fade;

const inserts = [];
const selects = [];
const logs = { info: [], warn: [], error: [] };
let signalRes, fadeRes;

before(async () => {
  mock.module(import.meta.resolve('../src/db/index.js'), {
    defaultExport: {
      async select(table, columns, opts) {
        selects.push({ table, columns, opts });
        if (dbState.selectThrows) throw new Error('select monitor_scores: canceling statement due to statement timeout');
        // Honour the selectors the way PostgREST would: equality on every
        // `match` key, membership on `in`.
        return PENDING
          .filter((r) => Object.entries(opts.match || {}).every(([k, v]) => r[k] === v))
          .filter((r) => Object.entries(opts.in || {}).every(([k, vals]) => vals.includes(r[k])))
          .map(({ game_id, market, side }) => ({ game_id, market, side }));
      },
      async insert(table, rows) {
        inserts.push({ table, rows });
        return { data: [], count: Array.isArray(rows) ? rows.length : 1 };
      },
    },
  });
  mock.module(import.meta.resolve('../src/store/index.js'), {
    namedExports: {
      getGames: () => slate,
      getIntel: (k) => (k === 'splits' ? splitsStore : []),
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
      notifyAll: async () => ({ total: 0, email: true, sms: false }),
    },
  });
  signal = (await import('../src/agents/signal-engine/index.js')).default;
  fade = (await import('../src/agents/public-fade/index.js')).default;
  signalRes = await signal.run();
  fadeRes = await fade.run();
});
after(() => mock.reset());

test('after a restart, rows already pending in the DB are not written again', () => {
  assert.deepEqual(inserts.filter((i) => i.table === 'monitor_scores'), [],
    'neither agent inserted into monitor_scores — the slate was already there');
  for (const [name, res] of [['signal-engine', signalRes], ['public-fade', fadeRes]]) {
    assert.equal(res.data.written, 0, `${name}: nothing was owed`);
    assert.equal(res.data.lost, 0, `${name}: nothing was lost — "nothing owed" is not a rejected write`);
    assert.equal(res.blocked, undefined, `${name}: a run that owes nothing is not blocked`);
    assert.equal(res.data.retried, 0, `${name}: nothing re-attempted`);
  }
  assert.equal(signalRes.data.qualifying, 1, 'the play still qualifies; it is just already persisted');
  assert.equal(fadeRes.data.count, 1, 'the fade is still a fade spot; it is just already persisted');
  assert.equal(fadeRes.data.graded, 0);
});

test('the seed reads are bounded to the slate and each agent reads its own rows', () => {
  const ms = selects.filter((s) => s.table === 'monitor_scores');
  assert.equal(ms.length, 2, 'one read per agent');
  for (const s of ms) {
    assert.equal(s.opts.match?.status, undefined, 'no pending-only filter — the graded play row above must still seed the set');
    assert.deepEqual(s.opts.in.status, ['pending', 'win', 'loss', 'push'], 'graded rows seed; expired ones never do');
    assert.deepEqual(s.opts.in.game_id, [GAME_ID]);
  }
  assert.equal(ms.filter((s) => s.opts.match?.tier === 'FADE (obs)').length, 1, 'public-fade seeds from fade rows only');
  assert.deepEqual(logs.warn.filter((l) => /pending read/.test(l)), [], 'a read that succeeded has nothing to warn about');
});

const msInserts = () => inserts.filter((i) => i.table === 'monitor_scores');
const msReads = () => selects.filter((s) => s.table === 'monitor_scores');
const keyOf = (r) => `${r.game_id}|${r.market}|${r.side}`;

test('a game that leaves the slate is not rebuilt, and the read names only the games still on it', async () => {
  // Game 1 is gone (its split lingers in the store); game 2 is new and the
  // DB has nothing for it.
  slate.splice(0, slate.length, game2);
  splitsStore.push(...intel2.splits);
  const readsBefore = msReads().length;
  const s = await signal.run();
  const f = await fade.run();
  const ms = msInserts();
  assert.deepEqual(ms.map((i) => i.rows.map(keyOf)), [[`${GAME_ID2}|ml|${HOME2}`], [`${GAME_ID2}|ml|${AWAY2}`]],
    'only the new game was written — nothing for the game that left, even with its split still in the store');
  assert.ok(ms.every((i) => i.rows.every((r) => r.game_id !== GAME_ID)), 'no row for the departed game');
  const reads = msReads().slice(readsBefore);
  assert.equal(reads.length, 2, 'one read per agent');
  for (const r of reads) {
    assert.deepEqual(r.opts.in.game_id, [GAME_ID2], 'the read is bounded to the CURRENT slate, not every game ever seen');
    assert.equal(r.opts.match?.status, undefined);
    assert.deepEqual(r.opts.in.status, ['pending', 'win', 'loss', 'push']);
    assert.equal(r.opts.limit, 1000, 'PostgREST\'s default max-rows; a larger limit is clamped silently');
  }
  for (const [name, res] of [['signal-engine', s], ['public-fade', f]]) {
    assert.equal(res.data.written, 1, name); assert.equal(res.data.lost, 0, name);
    assert.equal(res.data.retried, 0, name); assert.equal(res.blocked, undefined, name);
  }
  assert.deepEqual(logs.warn.filter((l) => /pending read/.test(l)), []);
});

test('the seed was folded into the landed set: the game comes back while the read is down and is still not re-written', async () => {
  slate.splice(0, slate.length, game, game2);
  dbState.selectThrows = true;
  const insertsBefore = msInserts().length, readsBefore = msReads().length;
  const s = await signal.run();
  const f = await fade.run();
  assert.equal(msInserts().length, insertsBefore, 'nothing written: game 1 is known from the seed, game 2 from its own landed insert');
  assert.equal(msReads().length, readsBefore, 'no candidate, so no read — the seed lives in the set, not in a per-run lookup');
  assert.deepEqual(logs.warn.filter((l) => /pending read/.test(l)), [], 'a read that never ran cannot fail');
  for (const [name, res] of [['signal-engine', s], ['public-fade', f]]) {
    assert.equal(res.data.written, 0, name); assert.equal(res.data.lost, 0, name);
    assert.equal(res.data.retried, 0, name); assert.equal(res.blocked, undefined, name);
  }
  assert.equal(s.data.qualifying, 2, 'both plays still qualify; both are already persisted');
  assert.equal(f.data.count, 2);
});
