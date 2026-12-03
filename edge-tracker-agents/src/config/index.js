// ══════════════════════════════════════════════════════════════
// Central configuration. Reads env, defines sports, budgets, rules.
// ══════════════════════════════════════════════════════════════

const env = process.env;

// Strip surrounding quotes and whitespace that often sneak into env values
// pasted in dashboards (a stray quote or newline in SUPABASE_URL would
// otherwise crash the Supabase client on startup).
function clean(v) {
  if (v == null) return '';
  return String(v).trim().replace(/^['"]+|['"]+$/g, '').trim();
}
function bool(v, dflt = false) {
  if (v == null) return dflt;
  return /^(1|true|yes|on)$/i.test(String(v).trim());
}
function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}
// A non-negative integer knob where 0 is an ACCEPTED value (e.g.
// blockedRunsMin: 0 = report on the first blocked run), so '' / '  ' / null
// must be rejected BEFORE coercion — Number('') is a finite 0, which is how
// `num(env.X, 2)` and `Number(env.X) || 2` both silently discard the operator's
// intent (the D10/D67/D79 family). Deliberately NOT a change to num(), which
// has 40+ call sites that depend on its current behaviour.
function intEnv(v, dflt) {
  const s = clean(v);                 // '' for null/undefined/whitespace/quotes
  if (s === '') return dflt;
  const n = Number(s);
  return Number.isInteger(n) && n >= 0 ? n : dflt;
}
function list(v, dflt = []) {
  if (!v) return dflt;
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

// ── Odds API budgeting ──────────────────────────────────────────
// Free tier = 500 req/month. Allocate by sport so MLB never starves the
// rest, and so we don't burn the month in the first week.
const ODDS_TIER_BUDGETS = { free: 500, starter: 20000, pro: 5000000 };
const ODDS_API_TIER = (env.ODDS_API_TIER || 'free').toLowerCase();
const ODDS_MONTHLY_BUDGET = ODDS_TIER_BUDGETS[ODDS_API_TIER] ?? ODDS_TIER_BUDGETS.free;

// Budget allocation across sports. These are SHAPE ONLY: how the allocatable
// pool is divided among the sports that are in the denominator. WHO is in that
// denominator is no longer decided here — it is derived per run from the free
// /sports active flag with a release grace (see the odds agent's header and
// ODDS_SEASON_GRACE_DAYS below), so a season ending releases its share without
// anyone editing this table. The shares still sum to 1.0, but the sum that
// prices a ceiling is the sum over the live denominator, not this one.
// Football-season defaults (Sep–Jan). Override any share with
// ODDS_ALLOC_<SPORT>=0.xx (e.g. ODDS_ALLOC_SOCCER=0.02); skip a sport entirely
// with ODDS_SKIP_SPORTS=SOCCER,WNBA (comma-separated).
const BUDGET_ALLOCATION = {
  NFL: 0.32,
  NCAAF: 0.16,
  MLB: 0.14,
  NBA: 0.10,
  NCAAB: 0.06,
  NHL: 0.06,
  SOCCER: 0.03,
  UFC: 0.04,
  BOXING: 0.02,
  WNBA: 0.02,
  TENNIS: 0.03,
  GOLF: 0.02,
};
for (const k of Object.keys(BUDGET_ALLOCATION)) {
  const v = Number(env[`ODDS_ALLOC_${k}`]);
  if (Number.isFinite(v) && v >= 0) BUDGET_ALLOCATION[k] = v;
}
// Release grace for the derived denominator: a sport stays in it for this many
// consecutive OBSERVED quiet days after the last day /sports reported it active
// (observed, not elapsed — see the odds agent header). Entry is immediate (one
// active observation), release takes the full window — the asymmetry is the
// point. Read through intEnv so an explicit 0 arrives as 0 rather than being
// coerced back to the default: `num()` and `Number(x) || 14` both turn that 0
// back into 14 (D80).
//
// FLOORED AT 7 IN PRODUCTION. Without a floor this single env integer is the
// only thing between the feature and the shape it exists to prevent:
// ODDS_SEASON_GRACE_DAYS=0 or =1 releases every quiet sport on the next run or
// two, which is D6 — football leaves the denominator on a Tuesday and every
// other ceiling inflates to fill the gap. Seven days is the shortest window
// that still covers an NFL/NCAAF week plus a slipped observation, so a value
// below it is never a configuration we would want honoured. The floor lives
// HERE and not in `seasonVerdicts`, whose `graceDays` argument stays free: the
// pure rules must still be drivable at 0 and 1 so the boundary itself can be
// tested, and a test owns its own clock either way.
const SEASON_GRACE_FLOOR = 7;
const ODDS_SEASON_GRACE_DAYS = Math.max(SEASON_GRACE_FLOOR, intEnv(env.ODDS_SEASON_GRACE_DAYS, 14));

const ODDS_SKIP_SPORTS = new Set(String(env.ODDS_SKIP_SPORTS || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));

// ── Football priority (Sep–Jan) ─────────────────────────────────
// The allocation shares above are CEILINGS, and spend is sequential — so a
// share alone doesn't protect football. In Sep 2026 MLB (3846) and soccer
// (1704) drained the month's 20k by day 15 while NFL had used 1064 of its
// ~7450 ceiling: football's share was never spent because the global pool was
// already gone. So in football season NFL + NCAAF also get a FLOOR — the
// credits they haven't spent yet are held back, and non-football sports may
// not dip into them.
// FOOTBALL_PRIORITY = auto (default, on Sep–Jan) | true (always) | false (off).
const FOOTBALL_SPORTS = ['NFL', 'NCAAF'];
const FOOTBALL_SEASON_MONTHS = new Set([8, 9, 10, 11, 0]); // Sep, Oct, Nov, Dec, Jan
const FOOTBALL_PRIORITY = (() => {
  const v = String(env.FOOTBALL_PRIORITY || 'auto').trim().toLowerCase();
  return v === 'true' ? true : v === 'false' ? false : 'auto';
})();
// Evaluated per call, not frozen at boot — a long-running process crosses months.
function footballPriorityOn(now = new Date()) {
  return FOOTBALL_PRIORITY === true
    || (FOOTBALL_PRIORITY === 'auto' && FOOTBALL_SEASON_MONTHS.has(now.getMonth()));
}

// ── Sports with a live in-play consumer ─────────────────────────
// Only these keep the odds agent's FULL post-tip polling tail (see
// POSTTIP_MIN in the odds agent). Everything else drops to MID/IDLE
// POSTTIP_MIN after its last tip, because nothing is reading the rest of
// the tail (D102).
//
// The NFL default MIRRORS nfl-live-index.js's own ENABLED predicate
// EXACTLY — `=== 'true'`, deliberately not bool(). bool() also accepts
// 1/yes/on, so `NFL_LIVE=1` would buy three hours of post-tip polling a
// night for a consumer that is still disabled. The two must agree or the
// cost is paid for nothing.
const NFL_LIVE_ON = String(env.NFL_LIVE || '').toLowerCase() === 'true';

// ── The post-tip tail for everyone else, in minutes ─────────────
// Read with intEnv, NOT the odds agent's hdrNum: hdrNum rejects '' but does
// not CLEAN, so `ODDS_POSTTIP_MIN='  '` (a dashboard paste) coerced to a
// finite 0 and closed the post-tip window entirely — silently, because 0 is
// also a legitimate setting here ("drop to MID/IDLE the moment a game tips").
// intEnv is the one reader in this file built for exactly that distinction:
// it cleans first, rejects blank BEFORE coercing, keeps an explicit 0, and
// refuses a negative (which, unfloored, would invert `dt >= -tailMs` onto
// PRE-tip games, and floored would silently become a different setting).
//
// The knob lives here and not beside its siblings in the odds agent because
// intEnv lives here and cannot be imported there: ~20 test files mock.module
// this file with `defaultExport` only, and a named import of a mocked module
// that lacks the name is a link-time SyntaxError. The sibling cadence knobs
// (ODDS_STRIKE_MIN, ODDS_NEAR_MIN, ODDS_MID_MIN, ODDS_IDLE_MIN,
// ODDS_MOVE_MAX_GAP_MIN, ODDS_STEAM_MAX_GAP_MIN) still read through
// `Number(...) ||` / hdrNum in the agent and have the same blank-and-negative
// behaviour — deliberately out of scope, recorded in D107.
//
// A rejected value warns ONCE, at load. The warning names the VARIABLE and
// the rule and never echoes the value (D80: no env value reaches a log).
const POSTTIP_DEFAULT_MIN = 45;
const POSTTIP_ASKED_MIN = intEnv(env.ODDS_POSTTIP_MIN, null);
if (clean(env.ODDS_POSTTIP_MIN) !== '' && POSTTIP_ASKED_MIN === null) {
  console.warn(`[config] ODDS_POSTTIP_MIN is not a non-negative integer — ignored, using ${POSTTIP_DEFAULT_MIN}`);
}
const ODDS_POSTTIP_MIN = POSTTIP_ASKED_MIN ?? POSTTIP_DEFAULT_MIN;

// ── The Odds API billing-cycle anniversary day (D113) ───────────
// The API's credit counter resets on ITS anniversary day, not the 1st. Unset,
// the odds agent learns the cycle at the first reset it observes (a jump in
// x-requests-remaining) and paces against the calendar until then. Set, the
// cycle is known from deploy day. 1–28 only: the API clamps anniversaries to
// the month's length and so do we, so 29–31 would describe a day that does
// not exist in February — rejected rather than guessed. Read through intEnv
// for the same reason as ODDS_POSTTIP_MIN above; a rejected value warns once
// and names the variable, never the value (D80).
const CYCLE_RESET_DAY_ASKED = intEnv(env.ODDS_CYCLE_RESET_DAY, null);
const ODDS_CYCLE_RESET_DAY = (CYCLE_RESET_DAY_ASKED !== null && CYCLE_RESET_DAY_ASKED >= 1 && CYCLE_RESET_DAY_ASKED <= 28)
  ? CYCLE_RESET_DAY_ASKED : null;
if (clean(env.ODDS_CYCLE_RESET_DAY) !== '' && ODDS_CYCLE_RESET_DAY === null) {
  console.warn('[config] ODDS_CYCLE_RESET_DAY is not an integer in 1..28 — ignored; the billing cycle will be learned at the first observed reset');
}

// The Odds API sport keys. Soccer covers 7 leagues we care about.
const SPORTS = {
  MLB: { key: 'baseball_mlb', emoji: '⚾', hasTotals: true },
  NBA: { key: 'basketball_nba', emoji: '🏀', hasTotals: true },
  NHL: { key: 'icehockey_nhl', emoji: '🏒', hasTotals: true },
  NFL: { key: 'americanfootball_nfl', emoji: '🏈', hasTotals: true },
  NCAAF: { key: 'americanfootball_ncaaf', emoji: '🏈', hasTotals: true },
  NCAAB: { key: 'basketball_ncaab', emoji: '🏀', hasTotals: true },
  WNBA: { key: 'basketball_wnba', emoji: '🏀', hasTotals: true },
  UFC: { key: 'mma_mixed_martial_arts', emoji: '🥊', hasTotals: false },
  BOXING: { key: 'boxing_boxing', emoji: '🥊', hasTotals: false },
  SOCCER: {
    key: 'soccer', emoji: '⚽', hasTotals: true,
    leagues: [
      'soccer_epl', 'soccer_spain_la_liga', 'soccer_italy_serie_a',
      'soccer_germany_bundesliga', 'soccer_france_ligue_one',
      'soccer_uefa_champs_league', 'soccer_usa_mls',
    ],
  },
  TENNIS: { key: 'tennis', emoji: '🎾', hasTotals: false, oddsSkip: true },
  GOLF: { key: 'golf', emoji: '⛳', hasTotals: false, oddsSkip: true },
};
for (const k of ODDS_SKIP_SPORTS) if (SPORTS[k]) SPORTS[k].oddsSkip = true;

// `liveSports` is compared against `g.sport` — the UPPER-CASE keys of SPORTS
// above — so it is normalised and validated the same way ODDS_SKIP_SPORTS is:
// upper-cased, then membership-tested against SPORTS. `ODDS_LIVE_SPORTS=nfl`
// silently bought nothing before this (it never matched 'NFL') and a typo
// bought nothing while reading as a configured sport. Unknown names are
// dropped with ONE warning that names the variable, how many were dropped and
// the known keys — but never echoes the value (D80). Which name was dropped is
// in the operator's own env; the count plus the valid set is enough to fix it.
const ODDS_LIVE_SPORTS_ASKED = list(env.ODDS_LIVE_SPORTS, NFL_LIVE_ON ? ['NFL'] : [])
  .map((s) => s.toUpperCase());
const ODDS_LIVE_SPORTS = ODDS_LIVE_SPORTS_ASKED.filter((s) => !!SPORTS[s]);
if (ODDS_LIVE_SPORTS.length !== ODDS_LIVE_SPORTS_ASKED.length) {
  console.warn(`[config] ODDS_LIVE_SPORTS: ${ODDS_LIVE_SPORTS_ASKED.length - ODDS_LIVE_SPORTS.length} of ${ODDS_LIVE_SPORTS_ASKED.length} names are not known sports and were dropped — known: ${Object.keys(SPORTS).join(',')}`);
}

// The Odds API bills by market × region, NOT by bookmaker — so every book here
// is FREE edge surface: more books = more chances one is slow (stale lines,
// arbs, +EV) and a sharper consensus median. Licensed US retail books only
// (offshore books would flag "edges" you can't bet). Defunct/unknown keys are
// harmlessly ignored by the API.
const BOOKS = ['fanduel', 'draftkings', 'williamhill_us', 'betmgm', 'pointsbetus', 'betrivers', 'fanatics', 'espnbet', 'hardrockbet', 'ballybet', 'betparx'];
// Human labels for the books we track (williamhill_us == Caesars on The Odds API).
const BOOK_LABELS = {
  fanduel: 'FanDuel', draftkings: 'DraftKings', williamhill_us: 'Caesars',
  betmgm: 'BetMGM', pointsbetus: 'PointsBet', betrivers: 'BetRivers', fanatics: 'Fanatics',
  espnbet: 'ESPN BET', hardrockbet: 'Hard Rock', ballybet: 'Bally Bet', betparx: 'betPARX',
};

// ── Agent schedules ─────────────────────────────────────────────
// Default interval (minutes) per agent. Claude-backed agents run on the
// slower side to control cost. Override any of them with an env var named
// INTERVAL_<NAME> (dashes → underscores), e.g. INTERVAL_INJURY=45,
// INTERVAL_PUBLIC_SPLITS=60. The orchestrator backs these off further on
// repeated failure (error recovery). Non-Claude agents (odds, sharp,
// schedule-spot, signal) stay fast since they cost nothing per run.
// Odds cadence scales with tier so the monthly request budget lasts:
// free (500/mo) polls slowly; paid tiers poll near real-time. Override with
// INTERVAL_ODDS. Frequent polling is what powers line-movement / steam / RLM
// detection — the free tier is really for testing; use Starter+ for live edges.
// Agent WAKE cadence (min). The odds agent self-paces which league keys it
// actually fetches per wake (strike 4m / near 10m / mid 30m / idle 3h), so a
// faster wake only enables the strike window — idle/mid keys still wait their
// full interval via the per-key dedup, so it does NOT add spend.
const ODDS_MIN_BY_TIER = { free: 180, starter: 3, pro: 2 };
// Timezone for clock-scheduled agents (injury). Game-day report windows are
// local-time concepts, so default to US Eastern.
const SCHEDULE_TZ = env.SCHEDULE_TZ || 'America/New_York';
const AGENT_DEFS = {
  odds: { label: 'Odds Ingestion', emoji: '📡', min: ODDS_MIN_BY_TIER[ODDS_API_TIER] ?? 30 },
  // Injury is free now (ESPN feed), so run it often to catch late scratches /
  // inactives that drop close to game time. Override with INTERVAL_INJURY.
  injury: { label: 'Injury Intelligence', emoji: '🏥', min: 30 },
  weather: { label: 'Weather Intelligence', emoji: '🌦️', min: 45 },
  // 5 (was 2): movement rows only change when odds fetches, and sharp now
  // reads 24 bounded selects per run from line_movements — at 2 min that is
  // 720/hour against a table /data-health has timed out on; at 5 it is 288.
  sharp: { label: 'Sharp Money Detection', emoji: '💰', min: 5 },
  power: { label: 'Power Ratings', emoji: '📊', times: ['08:00'], days: [1, 4] },
  // 4h (was 8h): RLM/freeze/pile-on are TIMING tells — 8h was blind most of the
  // day. Cost is one Claude web-search call per run (~6/day, pennies).
  'public-splits': { label: 'Public Betting Splits', emoji: '📈', min: 240 },
  'schedule-spot': { label: 'Schedule Spot', emoji: '🗓️', min: 30 },
  'mlb-context': { label: 'MLB Context (Umpire + Bullpen)', emoji: '⚾', min: 60 },
  signal: { label: 'Signal Engine', emoji: '🧠', min: 2 },
  'prop-engine': { label: 'Prop Engine', emoji: '🎯', min: 15 },
  clv: { label: 'CLV Tracker', emoji: '📉', min: 15 },
  grading: { label: 'Grading Agent', emoji: '✅', min: 30 },
  // Tennis module (Phase 3) — skip cleanly when no tournaments are active.
  'tennis-ingest': { label: 'Tennis Ingestion', emoji: '🎾', min: 1440 },
  // Rest-day data changes slowly — every 6h is plenty (was 30m, a budget drain).
  'tennis-fatigue': { label: 'Tennis Fatigue & Schedule', emoji: '🎾', min: 360 },
  'tennis-surface': { label: 'Tennis Surface & Style', emoji: '🎾', min: 60 },
  'tennis-signal': { label: 'Tennis Signal Engine', emoji: '🎾', min: 5 },
  // Disabled unless TENNIS_CLOSE_CAPTURE=true; self-no-ops otherwise.
  'tennis-close': { label: 'Tennis Close-Capture', emoji: '🎾', min: 20 },
  'ev-scanner': { label: '+EV / Boost Scanner', emoji: '💸', min: 5 },
  'arb-scanner': { label: 'Arbitrage & Middle Scanner', emoji: '🔒', min: 5 },
  'backtest': { label: 'Backtest / Track Record', emoji: '📊', min: 30 },
  'stale-line': { label: 'Slow-Book / Stale-Line', emoji: '🐢', min: 5 },
  'sharp-divergence': { label: 'Book Divergence / Sharp Side', emoji: '🧭', min: 5 },
  'key-number': { label: 'Key-Number Analysis', emoji: '🔑', min: 5 },
  'fair-line': { label: 'Fair-Line Model (experimental)', emoji: '🧪', min: 30 },
  'opp-grading': { label: 'Opportunity Grading', emoji: '🧮', min: 30 },
  'book-edges': { label: 'Book Edges Scorecard', emoji: '📕', min: 30 },
  'book-move': { label: 'Book Movement Attribution', emoji: '🧲', min: 15 },
  'combat-market': { label: 'Combat Market (C1)', emoji: '🥋', min: 10 },
  // Interval-based, but self-gates internally: UFC only fires Fri noon–3pm ET,
  // Boxing fires whenever a card is ≤48h out (throttled ~6h between Claude calls).
  'combat-weighin': { label: 'Weigh-In News (C2)', emoji: '⚖️', min: 120 },
  'combat-signal': { label: 'Combat Signal (C3)', emoji: '🥊', min: 5 },
  'combat-derivatives': { label: 'Combat Derivatives (C4)', emoji: '🎯', min: 10 },
  'public-fade': { label: 'Public-Fade Engine', emoji: '🎭', min: 5 },
  // NFL offseason prep modules — slow daily cadences (reference data, free).
  'nfl-power': { label: 'NFL Preseason Power', emoji: '🏈', min: 1440 },
  'nfl-win-totals': { label: 'NFL Win-Totals Model', emoji: '🏈', min: 720 },
  'nfl-schedule': { label: 'NFL Schedule Spots', emoji: '🗓️', min: 1440 },
  'nfl-props': { label: 'NFL Prop Baselines', emoji: '📊', min: 1440 },
  'nfl-totals': { label: 'NFL Scoring/Totals Model', emoji: '🏈', min: 720 },
  // Self-gates to NFL games near kickoff — dormant (cheap no-op) in the offseason.
  'nfl-inactives': { label: 'NFL Inactives-Speed', emoji: '🚑', min: 10 },
  'nfl-live': { label: 'NFL Live In-Game', emoji: '🔴', min: 1 },
  // College football Elo + situational + signal scoring on already-ingested odds ($0). NCAAF_MODEL=true to enable.
  'ncaaf-model': { label: 'NCAAF Model', emoji: '🏈', min: 360 },
  // Closing-line history for every NFL game (free ESPN pickcenter) → fav/dog, O/U by slot, div, band. Weekly.
  'nfl-history': { label: 'NFL Closing-Line History', emoji: '📚', min: 10080 },
  'ncaaf-history': { label: 'NCAAF Closing-Line History (Top 25)', emoji: '📚', min: 10080 },
  // Open→close for every sport on the slate ($0; name kept for run history, D95) — dormant on an empty slate.
  'nfl-line-move': { label: 'Opener→Close Lines (all sports)', emoji: '📐', min: 30 },
  // Disabled unless NFL_DERIVATIVES=true (costs Odds API credits); self-no-ops otherwise.
  'nfl-derivatives': { label: 'NFL Derivatives (team totals)', emoji: '🧩', min: 20 },
  'nfl-pace': { label: 'NFL Coaching/Pace', emoji: '⏱️', min: 1440 },
  // QB-status speed monitor (free ESPN injuries; dormant outside Aug–Feb).
  'nfl-qb': { label: 'NFL QB Status Watch', emoji: '🎯', min: 20 },
  // Measured style fingerprints + defensive funnels (free ESPN box scores).
  'nfl-style': { label: 'NFL Style & Funnels', emoji: '🎛️', min: 1440 },
  // MLB home-plate umpire totals tendency (self-learned, free StatsAPI).
  'mlb-umpire': { label: 'MLB Umpire Totals', emoji: '⚾', min: 360 },
  // MLB late starting-pitcher scratch monitor (speed edge, free StatsAPI).
  'mlb-lineup': { label: 'MLB Lineup / SP Scratch', emoji: '🔄', min: 10 },
  // MLB bullpen fatigue (real relief workload from box scores, free StatsAPI).
  'mlb-bullpen': { label: 'MLB Bullpen Fatigue', emoji: '🔥', min: 360 },
  // Weather-shift vs stale total (speed edge, reuses weather data — free).
  'weather-change': { label: 'Weather-Shift vs Line', emoji: '🌬️', min: 15 },
  // Prediction-market reference — disabled unless PREDICTION_MARKETS=true.
  'pred-market': { label: 'Prediction Markets (Poly/Kalshi)', emoji: '🔮', min: 10 },
  watchdog: { label: 'Self-Watchdog', emoji: '🛡️', min: 5 },
  digest: { label: 'Daily Digest', emoji: '📰', times: ['09:00'] },
};
const AGENTS = {};
for (const [name, d] of Object.entries(AGENT_DEFS)) {
  const envBase = name.toUpperCase().replace(/-/g, '_');
  if (d.times) {
    const times = list(env[`${envBase}_TIMES`], d.times);
    // Optional day-of-week restriction (0=Sun..6=Sat) — e.g. POWER_DAYS=1,4 for Mon/Thu.
    const daysRaw = env[`${envBase}_DAYS`];
    const days = daysRaw
      ? daysRaw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
      : (d.days || null);
    AGENTS[name] = { label: d.label, emoji: d.emoji, times, days, tz: SCHEDULE_TZ, cron: `@ ${times.join(', ')}${days ? ' days ' + days.join('/') : ''} ${SCHEDULE_TZ}` };
  } else {
    const m = Math.max(1, num(env[`INTERVAL_${envBase}`], d.min));
    const cron = m >= 60 ? `0 */${Math.round(m / 60)} * * *` : `*/${m} * * * *`;
    AGENTS[name] = { label: d.label, emoji: d.emoji, intervalMin: m, everyMs: m * 60_000, cron };
  }
}

const config = {
  dryRun: bool(env.DRY_RUN, false),

  // NFL derivative ingestion (team totals / alt lines) — OFF by default because
  // additional markets are billed per event on The Odds API. Enable with
  // NFL_DERIVATIVES=true once you're OK with the extra credit spend.
  nflDerivatives: bool(env.NFL_DERIVATIVES, false),

  // Tennis close-capture: fetch a near-start price for imminent matches so CLV
  // has a distinct close point. OFF by default to honor "ingest once a day".
  tennisCloseCapture: bool(env.TENNIS_CLOSE_CAPTURE, false),

  // Prediction-market reference (Polymarket + Kalshi) — sharp fair-value +
  // book-vs-exchange divergence signal. ON by default; data is free ($0).
  // Force off with PREDICTION_MARKETS=false if a public API shape drifts.
  predictionMarkets: bool(env.PREDICTION_MARKETS, true),

  supabase: {
    url: clean(env.SUPABASE_URL),
    key: clean(env.SUPABASE_SERVICE_ROLE_KEY) || clean(env.SUPABASE_KEY),
  },

  anthropic: {
    apiKey: clean(env.ANTHROPIC_API_KEY),
    // Probe order: modern models first (best results if the key supports them),
    // then the legacy fallback chain specified in the build brief.
    // Cheapest-capable first to control cost (Haiku ≈ 5× cheaper than Opus).
    // Override with ANTHROPIC_MODELS to prefer a stronger model.
    models: list(env.ANTHROPIC_MODELS, [
      'claude-haiku-4-5',
      'claude-sonnet-4-6',
      'claude-3-5-sonnet-20241022',
      'claude-3-haiku-20240307',
    ]),
    // Resolved at startup by detectModel().
    model: null,
  },

  oddsApi: {
    key: clean(env.ODDS_API_KEY),
    tier: ODDS_API_TIER,
    monthlyBudget: ODDS_MONTHLY_BUDGET,
    allocation: BUDGET_ALLOCATION,
    seasonGraceDays: ODDS_SEASON_GRACE_DAYS,
    footballSports: FOOTBALL_SPORTS,
    footballPriority: FOOTBALL_PRIORITY,
    footballPriorityOn,
    // Sports whose post-tip polling tail stays at the full -3.5h (D102),
    // upper-cased and validated against SPORTS above (D107).
    liveSports: ODDS_LIVE_SPORTS,
    // The tail for every OTHER sport, in minutes. The odds agent clamps this
    // to its own full-tail length — the bound lives where the tail does.
    postTipMin: ODDS_POSTTIP_MIN,
    // The billing cycle's anniversary day (1–28) or null = learn it from the
    // first observed reset (D113).
    cycleResetDay: ODDS_CYCLE_RESET_DAY,
    base: 'https://api.the-odds-api.com/v4',
  },

  twilio: {
    sid: env.TWILIO_ACCOUNT_SID || '',
    token: env.TWILIO_AUTH_TOKEN || '',
    from: env.TWILIO_FROM || '',
    enabled: !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM),
    fallbackNumbers: list(env.ALERT_NUMBERS, []),
  },

  // Email alerts (free via Gmail/any SMTP). Works alongside or instead of SMS.
  email: {
    host: clean(env.SMTP_HOST),
    port: num(env.SMTP_PORT, 465),
    user: clean(env.SMTP_USER),
    pass: env.SMTP_PASS || '',           // app password — don't strip quotes/spaces blindly
    from: clean(env.SMTP_FROM) || clean(env.SMTP_USER),
    to: list(env.ALERT_EMAILS, []),
    enabled: !!(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && env.ALERT_EMAILS),
  },

  server: {
    port: num(env.PORT, 8080),
    corsOrigins: list(env.CORS_ORIGINS, ['https://blake27w.github.io']),
  },

  // Token guarding research writes (dashboard form + MCP push). Blank = writes disabled.
  research: { token: clean(env.RESEARCH_TOKEN) },

  // ── Business rules ──
  rules: {
    confidenceFloor: num(env.CONFIDENCE_FLOOR, 70),
    // Min independent "primary" signals to qualify (a distinct Tier-1 edge, or a
    // Tier-2 handle>bets divergence). Default 2 → no single-signal plays; "sharp"
    // means two independent edges agreeing. Raise to 3 for an even tighter book.
    minPrimary: num(env.MIN_PRIMARY_SIGNALS, 2),
    // Exchange (Polymarket/Kalshi) edge is recorded on ML plays immediately but
    // adds 0 points until it proves positive CLV over this many tracked plays —
    // then it auto-promotes to a Tier-2 supporting signal. Validate-before-trust.
    exchangeMinSample: num(env.EXCHANGE_MIN_SAMPLE, 25),
    unitDollars: num(env.UNIT_DOLLARS, 12),
    // Totals probation: totals are a proven break-even market (75-75, -6.2% over
    // 150). While ON, new totals plays are observational + reduced-stake (kept out
    // of the headline record, still graded) until a totals sub-signal proves
    // positive CLV. Spreads/props/ml unaffected. Lift with TOTALS_PROBATION=false.
    totalsProbation: bool(env.TOTALS_PROBATION, true),
    totalsProbationStake: num(env.TOTALS_PROBATION_STAKE, 0.5), // stake multiplier while on probation
    // Tennis is observational until it proves positive CLV over a sample (kept
    // out of the headline record, still graded). Lift with TENNIS_OBSERVATIONAL=false.
    tennisObservational: bool(env.TENNIS_OBSERVATIONAL, true),
    // Max juice we'll surface as an opportunity (American). Even a real edge on
    // a heavy favorite means laying a brutal price. Anything worse than this needs
    // EXTREME confidence to surface: scanners require a corroborating sharp/RLM
    // signal, and signal-engine plays require a score ≥ extremeConfidence.
    // Default -140; loosen via MAX_OPP_JUICE=-200.
    maxOppJuice: num(env.MAX_OPP_JUICE, -140),
    // Score bar a play priced worse than maxOppJuice must clear to surface anyway.
    extremeConfidence: num(env.EXTREME_CONFIDENCE, 85),
    // Budget protection: discretionary Odds-API consumers (props, tennis,
    // derivatives) stand down when fewer than this many monthly credits remain,
    // reserving them for core odds ingestion. Set ODDS_BUDGET_RESERVE.
    oddsReserve: num(env.ODDS_BUDGET_RESERVE, ODDS_API_TIER === 'free' ? 50 : 1000),
    // DEFAULT TO UNDERS. An Over on a game total takes a -10 confidence penalty.
    overTotalPenalty: 10,
    // Unit sizing by raw score.
    sizing: [
      { min: 85, mult: 1.5, label: '1.5u' },
      { min: 75, mult: 1.0, label: '1u' },
      { min: 70, mult: 0.5, label: '0.5u' },
    ],
    // Error recovery: after this many consecutive failures, back off the interval.
    maxConsecutiveFailures: 3,
    // Consecutive runs an agent may report itself blocked before it is
    // reported. Default 1 = report the first one, because an agent that
    // returns `blocked` is ASSERTING the condition is real — for today's two
    // opt-ins it is a missing env var, immutable for the life of the process
    // (hasClaude() ANDs a client built once at module load with a detectModel()
    // called once and never retried), so run 2 confirms run 1 by construction
    // and a second run buys latency instead of signal. AGENT_BLOCKED_RUNS_MIN
    // raises it for any future agent whose blocked cause is genuinely
    // transient; 0 behaves as 1 and is accepted so the knob has no dead value.
    blockedRunsMin: intEnv(env.AGENT_BLOCKED_RUNS_MIN, 1),
    backoffMultiplier: 4,
    // Alert if an agent has been failing for this long.
    downAlertMs: 30 * 60_000,
  },

  SPORTS,
  BOOKS,
  BOOK_LABELS,
  AGENTS,
};

// Unit sizing helper shared by signal engine + grading.
export function unitFor(score) {
  for (const tier of config.rules.sizing) {
    if (score >= tier.min) {
      return { mult: tier.mult, label: tier.label, dollars: Math.round(tier.mult * config.rules.unitDollars * 100) / 100 };
    }
  }
  return { mult: 0, label: 'skip', dollars: 0 };
}

// Exported for test/agent-blocked.test.js: the 0-is-valid behaviour is the
// whole point of this reader, and asserting it through config.rules would need
// a module reload per env permutation.
export { intEnv };

export default config;
