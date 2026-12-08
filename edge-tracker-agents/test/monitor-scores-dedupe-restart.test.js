// ══════════════════════════════════════════════════════════════
// A restart must not re-write every current play and fade.
//
// Both dedupe sets live in module memory and are empty when the process comes
// up. Before D115 `public-fade` never read the DB at all, so every restart
// re-inserted every current fade into monitor_scores; `signal-engine` read the
// table but only to filter the write — the read never fed the set, and a
// throwing read fell through to memory-only silently. Now both seed their
// "landed" set from the pending rows the DB already holds for the slate
// (bounded `in.game_id`, `status=pending`; the fade read keyed to its own
// tier), so the first run after a restart owes nothing and says so.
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
// signal-engine play on HOME and the fade on AWAY, both still pending.
const PENDING = [
  { game_id: GAME_ID, market: 'ml', side: HOME, tier: '1.5u', status: 'pending' },
  { game_id: GAME_ID, market: 'ml', side: AWAY, tier: 'FADE (obs)', status: 'pending' },
];

const inserts = [];
const selects = [];
const logs = { info: [], warn: [], error: [] };
let signalRes, fadeRes;

before(async () => {
  mock.module(import.meta.resolve('../src/db/index.js'), {
    defaultExport: {
      async select(table, columns, opts) {
        selects.push({ table, columns, opts });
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
      getGames: () => [game],
      getIntel: (k) => (k === 'splits' ? intel.splits : []),
      signalsForGame: () => intel,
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
  const signal = (await import('../src/agents/signal-engine/index.js')).default;
  const fade = (await import('../src/agents/public-fade/index.js')).default;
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
    assert.equal(s.opts.match.status, 'pending');
    assert.deepEqual(s.opts.in.game_id, [GAME_ID]);
  }
  assert.equal(ms.filter((s) => s.opts.match.tier === 'FADE (obs)').length, 1, 'public-fade seeds from fade rows only');
  assert.deepEqual(logs.warn.filter((l) => /pending read/.test(l)), [], 'a read that succeeded has nothing to warn about');
});
