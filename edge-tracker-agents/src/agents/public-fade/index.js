// ══════════════════════════════════════════════════════════════
// Public-Fade Engine — fade the public, but ONLY where sharp money
// disagrees. Blindly fading lopsided public sides loses; the edge is in
// the spots where heavy public action meets a contradicting sharp signal:
//   • RLM — the line moved AGAINST the public side (strongest tell)
//   • handle < bets — fewer dollars than tickets on the public side
//     (the money is on the other side)
//   • sharp steam on the opposite side (from the sharp agent)
// Reads the public-splits + sharp data we already ingest — $0, no calls.
// Emits a fade play (the side opposite the public) with the reasons.
// ══════════════════════════════════════════════════════════════
import config from '../../config/index.js';
import db from '../../db/index.js';
import { logger } from '../../utils/index.js';
import { getGames, getIntel, setFadePlays } from '../../store/index.js';
import { computeMarkets } from '../../games/lines.js';

const PUBLIC_PCT = Number(process.env.FADE_PUBLIC_PCT) || 65;  // "heavy public" threshold
const HANDLE_GAP = Number(process.env.FADE_HANDLE_GAP) || 8;   // bets% − handle% gap that signals money on the fade side
// game|market|fade whose monitor_scores row LANDED. A key enters only after a
// successful insert, or is seeded from the DB's pending fade rows for the
// current slate — never at build time, so a rejected batch rebuilds the same
// rows next run and a restart does not re-write every current fade (D115).
const fadePersisted = new Set();
// game|market|fade built at least once this process — a candidate seen before
// is one an earlier run could not land (`data.retried`).
const fadeBuilt = new Set();
let pendingReadWarned = false;
// PostgREST's default `max-rows` (1000) clamps a larger `limit` silently; a
// pre-read answered with exactly this many rows may have dropped keys, which
// the seed would then treat as "not landed". Said once per process.
const PREREAD_LIMIT = 1000;
let prereadCapWarned = false;
const PREREAD_CAPPED = `public-fade pending read returned ${PREREAD_LIMIT} rows (the PostgREST max-rows clamp) — dedupe coverage may be incomplete`;
// Constant literal, no counts: the orchestrator treats a changed `blocked`
// reason as a new fault and resets the streak (D80), so an interpolated count
// would read `blockedRuns: 1` forever and churn reportDegraded every run.
const BLOCKED_WRITE = 'monitor_scores rejects the batch — run the alter column in scripts/schema.sql';

// The side to bet (opposite the public side), when we can name it.
function fadeOf(game, market, side) {
  const s = String(side || '').toLowerCase();
  if (market === 'total') { if (s.includes('over')) return 'Under'; if (s.includes('under')) return 'Over'; return null; }
  const home = game?.home, away = game?.away;
  const sur = (t) => String(t || '').toLowerCase().split(' ').pop();
  const isHome = s.includes('home') || (home && (s.includes(home.toLowerCase()) || s.includes(sur(home))));
  const isAway = s.includes('away') || (away && (s.includes(away.toLowerCase()) || s.includes(sur(away))));
  if (isHome && away) return away;
  if (isAway && home) return home;
  return null;
}

async function run() {
  const splits = getIntel('splits') || [];
  if (!splits.length) { setFadePlays([]); return { summary: 'no public splits to fade' }; }
  const sharp = getIntel('sharp') || [];
  const games = getGames();
  const byId = {}; for (const g of games) byId[g.game_id] = g;

  // Index sharp signals by game+market for opposite-side lookup.
  const sharpBy = new Map();
  for (const s of sharp) { const k = `${s.game_id}|${s.market === 'totals' ? 'total' : s.market}`; (sharpBy.get(k) || sharpBy.set(k, []).get(k)).push(s); }

  const sideKey = (s) => String(s || '').toLowerCase();
  const now = new Date().toISOString();
  const rows = [];
  for (const r of splits) {
    if (r.bets_pct == null || r.bets_pct < PUBLIC_PCT) continue;
    const g = byId[r.game_id];
    const reasons = [];
    let score = 50 + Math.min(20, Math.round((r.bets_pct - PUBLIC_PCT) * 0.8)); // lopsidedness

    if (r.rlm) { reasons.push('RLM — line moved against the public'); score += 22; }
    if (r.divergence != null && r.divergence <= -HANDLE_GAP) { reasons.push(`money on fade side (handle ${r.handle_pct}% < bets ${r.bets_pct}%)`); score += 13; }
    // Sharp steam on a DIFFERENT side than the public side, same game/market.
    const ss = (sharpBy.get(`${r.game_id}|${r.market}`) || []).find((x) => sideKey(x.side) !== sideKey(r.side));
    if (ss) { reasons.push(`sharp steam on ${ss.side}`); score += 15; }
    // Weaker tells from the splits upgrade: line frozen vs the crowd (books
    // content taking that action), and a late public pile-on.
    if (r.freeze) { reasons.push('line frozen vs heavy public'); score += 8; }
    const hardReasons = reasons.length; // rlm / handle-gap / steam / freeze = market tells
    if (r.pileon) { reasons.push('public piling on late'); score += 5; }

    if (!hardReasons) continue; // require a market tell — pile-on alone is a blind fade
    const fade = fadeOf(g, r.market, r.side);
    rows.push({
      sport: r.sport, game_id: r.game_id,
      matchup: g ? `${g.away} @ ${g.home}` : r.game_id,
      commence_time: g?.commence_time || null, market: r.market,
      public_side: r.side, fade_side: fade, bets_pct: r.bets_pct, handle_pct: r.handle_pct,
      divergence: r.divergence, rlm: !!r.rlm, score: Math.min(100, score), reasons, detected_at: now,
    });
  }
  rows.sort((a, b) => b.score - a.score);
  setFadePlays(rows);

  if (rows.length) {
    try { await db.insert('public_fades', rows.map((r) => ({ ...r, reasons: r.reasons }))); }
    catch (e) { logger.warn('public-fade', e.message); }
  }

  // GRADE THE FADES. These were the only signal with no validation loop —
  // persisted to monitor_scores as OBSERVATIONAL (out of the headline record,
  // reduced stake) so grading settles them and CLV judges them. Each market
  // tell gets its own signal id, so the per-signal CLV scorecard can tell us
  // WHICH fade tells actually beat the close (fade_rlm vs fade_freeze etc.).
  const gradeable = [];
  // In-batch dedupe: public-splits has none, so two splits rows on the same
  // game|market|fade_side are ordinary Claude output and would land as two
  // identical monitor_scores rows. (signal-engine needs no such set: its keys
  // per game are total|Under, total|Over, spread|side, ml|side — distinct by
  // construction.)
  const seen = new Set();
  for (const r of rows) {
    if (!r.fade_side) continue;
    const g = byId[r.game_id];
    if (!g) continue;
    const key = `${r.game_id}|${r.market}|${r.fade_side}`;
    if (fadePersisted.has(key) || seen.has(key)) continue;
    seen.add(key);
    const m = computeMarkets(g);
    let line = null, price = null;
    if (r.market === 'total') line = g.consensusTotal ?? m.total.consensus;
    else if (r.market === 'spread') { const ch = m.spread.consensusHome; line = ch == null ? null : (r.fade_side === g.home ? ch : -ch); }
    else if (r.market === 'ml') price = r.fade_side === g.home ? m.ml.consensusHome : m.ml.consensusAway;
    if ((r.market === 'total' || r.market === 'spread') && line == null) continue; // ungradeable without a number
    const sigs = [{ tier: r.rlm ? 1 : 2, id: 'fade', label: r.reasons.join(' · ') }];
    if (r.rlm) sigs.push({ tier: 1, id: 'fade_rlm', label: 'RLM vs public' });
    if (r.divergence != null && r.divergence <= -HANDLE_GAP) sigs.push({ tier: 2, id: 'fade_handle', label: 'handle < bets' });
    if (r.freeze) sigs.push({ tier: 3, id: 'fade_freeze', label: 'line frozen vs public' });
    const stake = Math.round(config.rules.unitDollars * 0.5 * 100) / 100;
    gradeable.push({
      key,
      sport: r.sport, game_id: r.game_id, matchup: r.matchup, market: r.market,
      side: r.fade_side, line, price,
      raw_score: r.score, score: r.score, confidence: r.score, tier: 'FADE (obs)',
      unit_mult: 0.5, unit_dollars: stake, t1_count: r.rlm ? 1 : 0,
      signals: sigs, qualified: true, observational: true,
      live: !!(g.commence_time && Date.parse(g.commence_time) <= Date.now()),
      status: 'pending', scored_at: now,
    });
  }
  // Rows the DB already holds for this slate are landed by definition: seed
  // the set from them so a restart is idempotent without a unique index.
  // Pending and graded rows seed it — a graded row on a game still on the
  // slate must suppress a rebuild too — but never `expired`: a rescheduled
  // game carries an expired old row beside a legitimately fresh fade (see
  // grading's keeper note). Bounded to the slate and keyed on the fade tier so
  // only fade rows seed it.
  const pendingKeys = new Set();
  if (gradeable.length) {
    try {
      const slateIds = [...new Set(games.map((g) => g.game_id))];
      const ex = await db.select('monitor_scores', 'game_id,market,side', { match: { tier: 'FADE (obs)' }, in: { game_id: slateIds, status: ['pending', 'win', 'loss', 'push'] }, limit: PREREAD_LIMIT });
      for (const r of ex) pendingKeys.add(`${r.game_id}|${r.market}|${r.side}`);
      if (ex.length >= PREREAD_LIMIT && !prereadCapWarned) { prereadCapWarned = true; logger.warn('public-fade', PREREAD_CAPPED); }
    } catch (e) {
      // Memory-only dedupe until the next run that reads; said once per process.
      if (!pendingReadWarned) { pendingReadWarned = true; logger.warn('public-fade', `pending read failed — memory dedupe only: ${e.message}`); }
    }
  }
  const candidates = gradeable.filter((r) => !pendingKeys.has(r.key));
  const retried = candidates.filter((r) => fadeBuilt.has(r.key)).length;
  for (const r of candidates) fadeBuilt.add(r.key);
  // `key` is the dedupe handle, not a monitor_scores column.
  const toPersist = candidates.map(({ key, ...r }) => r);
  // `toPersist.length` is what was BUILT; `written` is what LANDED. PostgREST
  // applies the batch as one statement, so one rejected row loses the whole
  // run — and `catch { warn }` under a summary that still read "N new →
  // grading" is why the half-point `price` median went unnoticed for nine runs
  // on the sibling table (D104, the D99 idiom). "Nothing happened" and "I
  // could not write it" must never look the same.
  let written = 0, lost = 0;
  if (toPersist.length) {
    try {
      await db.insert('monitor_scores', toPersist);
      written = toPersist.length;
      for (const r of candidates) fadePersisted.add(r.key);
    } catch (e) {
      lost = toPersist.length;
      logger.error('public-fade', `persist: ${lost}/${toPersist.length} rows lost — ${e.message}`);
    }
  }
  for (const k of pendingKeys) fadePersisted.add(k);

  return {
    summary: `${rows.length} fade spots (${toPersist.length} new → grading: ${written} written${lost ? `, ${lost} lost` : ''}) · public ≥${PUBLIC_PCT}% + market tell`,
    // A run that built fades and landed none of them succeeded while unable to
    // do its job — D80's definition, so it goes down the blocked channel.
    blocked: written === 0 && lost > 0 ? BLOCKED_WRITE : undefined,
    data: { count: rows.length, graded: toPersist.length, written, lost, retried },
  };
}

export default { name: 'public-fade', run };
