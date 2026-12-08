// ══════════════════════════════════════════════════════════════
// Signal Engine — the master scorer, built on the edge philosophy:
// our edge is information asymmetry and market inefficiency, NOT
// trends the books already price in. CLV (beating the close) is the
// north-star metric the CLV Tracker measures; this engine decides what
// to play and how big.
//
// SIGNAL TIERS (base 50; each tier adds points, capped at 95 — never 100)
//   Tier 1 (+20, primary edge): RLM vs heavy public, steam (spreads/ml only),
//     significant (15+ mph) DIRECTIONAL wind on totals.
//   Tier 2 (+10, supporting): handle≫bets divergence, power-vs-line gap,
//     key starter OUT, park/bullpen spot, schedule spot, steam on TOTALS.
//   Tier 3 (+3, CONFIRMATION ONLY): structural Under trend.
//
// SCORING: diminishing returns on correlated (same-id) signals — first counts
//   full, repeats decay ×0.6. Tier-1 count is DISTINCT ids (independent edges).
//
// QUALIFYING: score ≥ 70 AND ≥1 Tier-1 edge AND ≥ minPrimary (default 2)
//   independent primary signals, where a primary = a distinct Tier-1 OR a
//   Tier-2 handle>bets divergence. No single-signal plays; "sharp" = two
//   independent edges agreeing.
//
// UNDER BIAS: Over totals take a -10 penalty and need 2+ independent Tier 1.
//   Spreads / moneylines / props are exempt.
//
// TOTALS PROBATION (rules.totalsProbation): while on, totals are observational
//   + reduced-stake (out of the headline record, still graded, no alerts) until
//   a totals sub-signal proves positive CLV. Spreads/ml/props unaffected.
// ══════════════════════════════════════════════════════════════
import config, { unitFor } from '../../config/index.js';
import db from '../../db/index.js';
import { logger, notifyAll } from '../../utils/index.js';
import { getGames, getPower, signalsForGame, setPlays, getPredMarket, getBacktest, getNflTotals, getNflPace } from '../../store/index.js';
import { computeMarkets } from '../../games/lines.js';

// Fight sports are excluded from the team engine until they get a dedicated model.
const FIGHT_SPORTS = new Set(['UFC', 'BOXING']);

const { rules } = config;
const TIER_POINTS = { 1: 20, 2: 10, 3: 3 };
const CONF_CEILING = 95;   // nothing is ever a certainty — never let a play hit 100
const STACK_DECAY = 0.6;   // correlated (same-id) signals decay: 1st full, then ×0.6, ×0.36 …

// Plays we've already alerted on this process lifetime — the NOTIFICATION
// dedupe. Set at build time on purpose: an alert must not re-fire when the
// monitor_scores batch below is rejected (the SMS already went).
const alerted = new Set();
// Plays whose monitor_scores row LANDED — the DB dedupe, a separate concern
// from `alerted`. A key enters only after a successful insert, or is seeded
// from the pending rows already in the DB for the current slate, so a
// rejected batch rebuilds the same rows next run while they still qualify
// instead of recording them as written (D115).
const persisted = new Set();
let pendingReadWarned = false;
// PostgREST's default `max-rows` (1000) clamps a larger `limit` silently; a
// pre-read answered with exactly this many rows may have dropped keys, which
// the seed would then treat as "not landed". Said once per process.
const PREREAD_LIMIT = 1000;
let prereadCapWarned = false;
const PREREAD_CAPPED = `signal-engine pending read returned ${PREREAD_LIMIT} rows (the PostgREST max-rows clamp) — dedupe coverage may be incomplete`;
const keyOf = (p) => `${p.game_id}|${p.market}|${p.side}`;
// Constant literal, no counts: the orchestrator treats a changed `blocked`
// reason as a new fault and resets the streak (D80), so an interpolated count
// would read `blockedRuns: 1` forever and churn reportDegraded every run.
const BLOCKED_WRITE = 'monitor_scores rejects the batch — run the alter column in scripts/schema.sql';

const isPitcher = (pos) => /\b(P|SP|RP|LHP|RHP)\b/i.test(String(pos || ''));
const sideEq = (a, b) => { const x = String(a || '').toLowerCase(), y = String(b || '').toLowerCase(); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };

// Has the exchange (Polymarket/Kalshi) edge proven positive CLV? Read from the
// backtest's per-signal CLV scorecard. Until it has, the signal is recorded on
// plays but adds 0 points; once it beats the close over a real sample, it
// auto-promotes to a Tier-2 supporting signal.
function exchangeValidated() {
  const card = (getBacktest()?.signalClv || []).find((s) => s.id === 'exchange');
  return !!card && card.n >= rules.exchangeMinSample && card.beatPct > 50 && card.avgClv > 0;
}

// Assemble the tiered signals for one market+side from the intel store.
function collectSignals(game, market, side, intel, power, exchange) {
  const sigs = [];
  const add = (tier, id, label) => sigs.push({ tier, id, label });
  const isTotal = market === 'total';
  const under = side === 'Under';

  // ── Tier 1: information-asymmetry edges ──
  for (const s of intel.splits) {
    if (s.rlm && s.market === market) {
      const publicOver = String(s.side || '').toLowerCase().includes('over');
      if (!isTotal || under === publicOver) add(1, 'rlm', `RLM vs ${s.bets_pct ?? '?'}% public (${s.side})`);
    }
  }
  for (const s of intel.sharp) {
    const mk = isTotal ? 'totals' : (market === 'spread' ? 'spreads' : 'h2h');
    // Require the steam to be on THIS side (not just this market) — otherwise a
    // steam on the opposite side would wrongly credit a Tier-1 to this play.
    if (s.market !== mk || s.side !== side) continue;
    // Steam on TOTALS is a supporting (Tier-2) signal, not a primary edge: it
    // can help a totals play but can't qualify one on its own (totals need an
    // independent primary). On spreads/ml steam stays a Tier-1 edge.
    if (isTotal) add(2, 'steam', `${s.detail || 'steam move'} (totals — supporting)`);
    else add(1, 'steam', s.detail || 'steam move');
  }
  if (isTotal && under) {
    for (const w of intel.weather) {
      // total_impact === 'under' already requires a valid IN-blowing wind for MLB
      // (direction-aware) or strong wind for NFL — so this never fires on a wind
      // blowing OUT (which would be an Over indicator, i.e. a no-play).
      if (!w.dome && (w.wind_mph || 0) >= 15 && w.total_impact === 'under') {
        const dir = w.wind_effect === 'in' ? ' blowing in' : '';
        add(1, 'wind', `Wind ${Math.round(w.wind_mph)}mph${dir} → Under`);
      }
    }
  }

  // ── Tier 2: supporting ──
  for (const s of intel.splits) {
    if (s.divergence != null && s.divergence >= 8 && s.market === market) {
      const sharpUnder = String(s.side || '').toLowerCase().includes('under');
      if (!isTotal || under === sharpUnder) add(2, 'divergence', `Handle ${s.handle_pct}% > bets ${s.bets_pct}% (sharp side)`);
    }
  }
  if (isTotal) {
    // Key OUT players support an Under, but don't qualify a play alone (info, not
    // a confirmed market edge) — one supporting signal per game regardless of count.
    if (under) {
      const outs = intel.injuries.filter((i) => i.status === 'OUT' && i.impact === 'high' && !isPitcher(i.pos));
      if (outs.length) add(2, 'injury_out', `${outs.length} key OUT (${outs[0].player}${outs.length > 1 ? ' +' + (outs.length - 1) : ''})`);
    }
    if (under) for (const sp of intel.schedule) add(2, 'schedule', sp.detail);
    for (const m of intel.mlbContext) {
      if (m.total_lean === 'under' && under) add(2, 'bullpen', 'Bullpen/park lean Under');
      if (m.total_lean === 'over' && !under) add(2, 'bullpen_over', 'Bullpen lean Over');
    }
    for (const w of intel.weather) {
      const wind = w.wind_mph || 0;
      if (under && !w.dome && wind >= 10 && wind < 15 && w.total_impact === 'under') add(2, 'weather_mild', `Wind ${Math.round(wind)}mph`);
    }
    // Home-plate umpire run tendency (self-learned) — supporting only.
    for (const u of intel.umpire || []) {
      if (u.lean === 'under' && under) add(2, 'umpire', u.note || 'Under-leaning plate ump');
      if (u.lean === 'over' && !under) add(2, 'umpire_over', u.note || 'Over-leaning plate ump');
    }
    // Late starting-pitcher change (speed edge) — supporting only.
    for (const lp of intel.lineup || []) {
      if (lp.lean === 'under' && under) add(2, 'pitcher_change', lp.note || 'SP upgrade → Under');
      if (lp.lean === 'over' && !under) add(2, 'pitcher_change_over', lp.note || 'SP downgrade → Over');
    }
    // Gassed bullpen (real relief workload) → Over — supporting only.
    for (const bf of intel.bullpenFatigue || []) {
      if (bf.lean === 'over' && !under) add(2, 'bullpen_fatigue', bf.note || 'Gassed bullpen → Over');
    }
  } else if (power) {
    // Power-rating vs market-line gap (spread/ml). Supporting only — never a
    // standalone qualifier (consistent with "power is priced in already").
    const h = power[game.home]?.rating, a = power[game.away]?.rating;
    if (h != null && a != null && Math.abs(h - a) >= 6) {
      const fav = h > a ? game.home : game.away;
      if (String(side).includes(fav)) add(2, 'power', `Power edge ${fav} (+${Math.round(Math.abs(h - a))})`);
    }
  }

  // ── Tier 3: confirmation only ──
  if (isTotal && under) add(3, 'under_bias', 'Structural Under edge (public over-bets Overs)');
  // NFL model leans (scoring environment + curated pace map) — CONFIRMATION
  // only, never qualifies a play; promoted only if their per-signal CLV proves
  // they beat the close (same rule as every model lean).
  if (isTotal && game.sport === 'NFL') {
    const nt = getNflTotals();
    const tl = nt && (nt.leans || []).find((l) => l.game_id === game.game_id);
    if (tl && ((tl.side === 'Under') === under)) add(3, 'nfl_env', `Scoring model ${tl.side} (proj ${tl.proj} vs ${tl.posted})`);
    const np = getNflPace();
    const pl = np && (np.live || []).find((l) => l.game_id === game.game_id);
    if (pl && ((pl.lean === 'under') === under)) add(3, 'nfl_pace', `Pace map leans ${pl.lean === 'under' ? 'Under' : 'Over'}`);
  }

  // Exchange (Polymarket/Kalshi) edge — ML only, supporting. Recorded always so
  // its CLV accrues; adds points (Tier 2) ONLY once it's proven to beat the
  // close (tier 0 = recorded, 0 points, until validated).
  if (market === 'ml' && exchange && exchange.edge) {
    add(exchange.validated ? 2 : 0, 'exchange', `Exchange underprices ${exchange.edge.edge_pct}% (${exchange.edge.source})`);
  }

  return sigs;
}

function score(sigs, side, market) {
  // Base 50. Diminishing returns: the FIRST signal of each id counts at full
  // tier weight; additional CORRELATED observations of the same id decay
  // (×0.6, ×0.36 …) — e.g. several books moving the same line are one edge,
  // not many. DIFFERENT ids are independent mechanisms (weather vs sharp) and
  // each start fresh at full weight. Confidence is capped below 100 so the
  // distribution keeps the spread the CLV analysis needs to learn from.
  let raw = 50;
  const seen = {};
  for (const s of sigs) {
    const pts = TIER_POINTS[s.tier] || 0;
    const n = seen[s.id] || 0;
    raw += pts * Math.pow(STACK_DECAY, n);
    seen[s.id] = n + 1;
  }
  raw = Math.min(CONF_CEILING, Math.round(raw));
  // Count DISTINCT Tier-1 ids (independent edges), not raw occurrences — so two
  // correlated steam reads can't masquerade as two independent Tier-1 signals.
  const t1 = new Set(sigs.filter((s) => s.tier === 1).map((s) => s.id)).size;
  const hasDivergence = sigs.some((s) => s.id === 'divergence');

  let finalScore = raw;
  let overPenalty = false;
  if (market === 'total' && side === 'Over') { finalScore -= rules.overTotalPenalty; overPenalty = true; }
  finalScore = Math.max(0, Math.min(CONF_CEILING, finalScore));
  return { raw, score: finalScore, t1, hasDivergence, overPenalty };
}

function qualifies(side, market, sc, price) {
  if (sc.score < rules.confidenceFloor) return false;
  // No single-signal plays. Require at least one true Tier-1 edge AND a total of
  // `minPrimary` independent primary signals, where a primary = a distinct Tier-1
  // OR a Tier-2 handle>bets divergence. Default 2 → "sharp" means two independent
  // edges agreeing (e.g. RLM + steam, or steam + sharp-money divergence), not one.
  const primary = sc.t1 + (sc.hasDivergence ? 1 : 0);
  if (sc.t1 < 1 || primary < rules.minPrimary) return false;
  // Over totals must clear an even higher bar: 2+ independent Tier 1 signals.
  if (market === 'total' && side === 'Over' && sc.t1 < 2) return false;
  // Heavy juice (worse than maxOppJuice, e.g. -140): only surface with EXTREME
  // confidence — laying a brutal price is rarely worth it otherwise.
  if (price != null && price < rules.maxOppJuice && sc.score < rules.extremeConfidence) return false;
  return true;
}

async function run() {
  const games = getGames();
  if (!games.length) return { summary: 'no games to score' };

  const now = new Date().toISOString();
  const rows = [];
  const plays = [];
  const newAlerts = [];

  // Exchange (Polymarket/Kalshi) edges + whether they've earned scoring weight.
  const exEdges = getPredMarket()?.edges || [];
  const exValidated = exchangeValidated();

  for (const g of games) {
    // Fight sports (UFC, Boxing) have no play model yet — they're handled
    // separately and must never run through the team engine / Under bias.
    if (FIGHT_SPORTS.has(g.sport)) continue;
    const intel = signalsForGame(g.game_id);
    const meta = config.SPORTS[g.sport] || {};
    const power = getPower(g.sport);
    const candidates = [];

    // Totals: Under (preferred) and Over.
    if (meta.hasTotals && g.consensusTotal != null) {
      for (const side of ['Under', 'Over']) {
        candidates.push({ market: 'total', side, line: g.consensusTotal, sigs: collectSignals(g, 'total', side, intel, power) });
      }
    }
    // Spread / ML: side from sharp/divergence, else power as a soft tiebreak.
    const sideSpread = pickTeamSide(intel, 'spread') || pickPowerSide(power, g);
    if (sideSpread) {
      // Capture the consensus spread number for the chosen side so it can be graded.
      const consH = computeMarkets(g).spread.consensusHome;
      const spreadLine = consH == null ? null : (sideSpread === g.home ? consH : -consH);
      candidates.push({ market: 'spread', side: sideSpread, line: spreadLine, sigs: collectSignals(g, 'spread', sideSpread, intel, power) });
    }
    const sideMl = pickTeamSide(intel, 'ml') || pickPowerSide(power, g);
    if (sideMl) {
      // Carry the consensus ML price so the juice gate can reject heavy chalk
      // (worse than maxOppJuice) unless the play has extreme confidence.
      const ml = computeMarkets(g).ml;
      const mlPrice = sideMl === g.home ? ml.consensusHome : ml.consensusAway;
      const exEdge = exEdges.find((e) => e.game_id === g.game_id && sideEq(e.side, sideMl)) || null;
      candidates.push({ market: 'ml', side: sideMl, line: null, price: mlPrice, sigs: collectSignals(g, 'ml', sideMl, intel, power, { edge: exEdge, validated: exValidated }) });
    }

    for (const c of candidates) {
      const sc = score(c.sigs, c.side, c.market);
      const qualified = qualifies(c.side, c.market, sc, c.price);
      const unit = qualified ? unitFor(sc.score) : unitFor(0);
      // Totals probation: keep grading them, but mark observational (out of the
      // headline record) and cut the stake until a totals sub-signal proves CLV.
      const probation = c.market === 'total' && rules.totalsProbation;
      const stakeMult = probation ? (rules.totalsProbationStake || 0.5) : 1;
      // Live = the play was issued AFTER the game started (in-game), vs pre-game.
      const live = !!(g.commence_time && Date.parse(g.commence_time) <= Date.parse(now));
      const row = {
        sport: g.sport, game_id: g.game_id, matchup: `${g.away} @ ${g.home}`,
        commence_time: g.commence_time,
        market: c.market, side: c.side, line: c.line, price: c.price ?? null,
        raw_score: sc.raw, score: sc.score, confidence: sc.score,
        tier: probation ? `${unit.label} (prob)` : unit.label,
        unit_mult: Math.round(unit.mult * stakeMult * 100) / 100,
        unit_dollars: Math.round(unit.dollars * stakeMult * 100) / 100,
        t1_count: sc.t1, signals: c.sigs, qualified, over_penalty_applied: sc.overPenalty,
        observational: probation, live, status: 'pending', scored_at: now,
      };
      rows.push(row);
      if (qualified) {
        plays.push(row);
        const key = `${g.game_id}|${c.market}|${c.side}`;
        if (!alerted.has(key)) { alerted.add(key); newAlerts.push(row); }
      }
    }
  }

  // Persist every qualifying play whose row has not LANDED yet — not
  // `newAlerts`: that set is the notification dedupe and is marked at build
  // time, so keying the write on it meant a rejected batch left the keys set
  // and the rows gone, and the next run reported `written 0, lost 0` as if
  // nothing was owed (the D108 gap). `persisted` is marked only after the
  // insert returns, and is seeded from the DB's rows for this slate (pending
  // and graded — a graded row on a game still on the slate must suppress a
  // rebuild too; NOT `expired`, which a rescheduled game carries beside a
  // legitimately fresh play, see grading's keeper note) so a restart does not
  // re-write every current play.
  // `newAlerts.length` is what was BUILT; `written` is what LANDED. PostgREST
  // applies the batch as one statement, so one rejected row loses the whole
  // run — and `catch { warn }` under a summary that still read "N new" is why
  // the half-point `price` median went unnoticed for nine runs on the sibling
  // table (D104, the D99 idiom). "Nothing happened" and "I could not write it"
  // must never look the same.
  let written = 0, lost = 0;
  let retried = 0;
  let candidates = plays.filter((p) => !persisted.has(keyOf(p)));
  const pendingKeys = new Set();
  if (candidates.length) {
    // Bounded to the slate: ~150 ids is a long PostgREST URL but well under
    // its limits; chunk at 200 ids if the slate ever grows.
    try {
      const slateIds = [...new Set(games.map((g) => g.game_id))];
      const ex = await db.select('monitor_scores', 'game_id,market,side', { in: { game_id: slateIds, status: ['pending', 'win', 'loss', 'push'] }, limit: PREREAD_LIMIT });
      for (const r of ex) pendingKeys.add(`${r.game_id}|${r.market}|${r.side}`);
      if (ex.length >= PREREAD_LIMIT && !prereadCapWarned) { prereadCapWarned = true; logger.warn('signal', PREREAD_CAPPED); }
    } catch (e) {
      // Memory-only dedupe until the next run that reads; said once per process.
      if (!pendingReadWarned) { pendingReadWarned = true; logger.warn('signal', `pending read failed — memory dedupe only: ${e.message}`); }
    }
    candidates = candidates.filter((p) => !pendingKeys.has(keyOf(p)));
    // A candidate that is not new this run is one an earlier run built and
    // could not land — the visible trace of a self-heal.
    const newKeys = new Set(newAlerts.map(keyOf));
    retried = candidates.filter((p) => !newKeys.has(keyOf(p))).length;
  }
  // commence_time is for the dashboard (via /plays); not a monitor_scores column.
  const toPersist = candidates.map(({ commence_time, ...r }) => r);
  if (toPersist.length) {
    try {
      await db.insert('monitor_scores', toPersist);
      written = toPersist.length;
      for (const p of candidates) persisted.add(keyOf(p));
    } catch (e) {
      lost = toPersist.length;
      logger.error('signal', `play write: ${lost}/${toPersist.length} rows lost — ${e.message}`);
    }
  }
  // Rows the DB already holds are landed by definition, whatever this run's
  // insert did.
  for (const k of pendingKeys) persisted.add(k);
  setPlays(plays);

  for (const p of newAlerts) {
    if (p.observational) continue; // probation totals are graded but not real-stake — don't push alerts
    // Actionable one-liner: LIVE flag first (most time-sensitive), the side +
    // line + price to bet, then the matchup and conviction.
    const lv = p.live ? '🔴 LIVE — ' : '';
    const pr = p.price != null ? ` ${p.price > 0 ? '+' + p.price : p.price}` : '';
    const body = `${lv}🟢 BET ${p.sport}: ${p.side} ${p.line ?? ''}${pr} — ${p.matchup} · ${Math.round(p.score)} conf, ${p.t1_count} T1, ${p.tier}/$${p.unit_dollars}`;
    try {
      const r = await notifyAll(`Edge Tracker play: ${p.sport} ${p.side}`, body);
      await db.insert('alert_log', { type: r.email && !r.sms ? 'email' : 'sms', channel: 'signal', recipients: r.total, body, sport: p.sport, game_id: p.game_id, status: 'sent' });
    } catch (e) { logger.warn('signal', `alert: ${e.message}`); }
  }

  return {
    summary: `${plays.length} qualifying plays (${newAlerts.length} new, ${written} written${lost ? `, ${lost} lost` : ''}) from ${games.length} games`,
    gamesMonitored: games.length,
    // A run that built plays and landed none of them succeeded while unable to
    // do its job — D80's definition, so it goes down the blocked channel. The
    // reason is a CONSTANT literal: the orchestrator reads a changed reason as
    // a new fault and restarts the streak, so counts stay in the summary.
    blocked: written === 0 && lost > 0 ? BLOCKED_WRITE : undefined,
    data: { qualifying: plays.length, newAlerts: newAlerts.length, scored: rows.length, written, lost, retried },
  };
}

// Side for spread/ml from a Tier-1 (steam) or Tier-2 (divergence) signal.
function pickTeamSide(intel, market) {
  for (const s of intel.sharp) {
    if (s.market === (market === 'spread' ? 'spreads' : 'h2h')) return s.side;
  }
  for (const s of intel.splits) {
    if (s.market === market && s.divergence != null && s.divergence >= 8) return s.side;
  }
  return null;
}

// Soft fallback only: the side power ratings favor (won't qualify on its own).
function pickPowerSide(power, g) {
  const h = power[g.home]?.rating, a = power[g.away]?.rating;
  if (h == null || a == null || Math.abs(h - a) < 6) return null;
  return h > a ? `${g.home}` : `${g.away}`;
}

export default { name: 'signal', run };
