Edge Tracker prop models. Setup: bash fetch_data.sh ./edge ; export EDGE_DIR=./edge ; run python from this folder.
NFL: from nflprops import *; st,g,pbp,sn,inj=load(); res=project(2026, WEEK, [(away,home,spread_home_fav,total)], st,g,pbp,sn,inj, injury_week=WEEK, out_ids=[gsis ids]); sm=summarize(res)
  -> markets: Receptions, Rec Yds, Rush Yds, Rush Att, Pass Yds, Completions, Pass Att, Pass TDs, Anytime TD. p_over(row,line).
NBA: from nbaprops import *; p=load(); res=project('YYYY-MM-DD', [(away_abbr,home_abbr)], p, out_names={...}); sm=summarize(res)  (ESPN abbrs: NY GS SA NO WSH UTAH)
  -> markets: Points, Rebounds, Assists, 3PM, PRA.
Pricing: from price import price; D=price(sm, [(player,market,line,odds_over,odds_under_or_None)], [(player,anytime_td_odds)], id_prefix, start, game, book, updated_iso, p_over, flags={player: note}, league="NFL"|"NBA")
Verdicts: play edge>=8%, lean 4-8%. Sizing: max 0.5u until 50 graded model props; NBA paper through 11/9; correlated props on one player = one position.
Backtests (W4-8 2026 NFL; 2025-26 NBA): medians ~50/50, middle-50% ranges cover ~50%. Model cannot see returning players or role changes — always read news.

v2 (11/16/2026):
- NBA calibration ON in nbaprops.summarize (CAL dict; CAL_ON=False reproduces v1). Fit on 1,342 graded rows/market 11/2-11/15: raw model ran LOW on all markets (PTS +0.65, REB +0.24, AST +0.34, 3PM +0.30); earlier "over-median 37-42%" readings were ties at the median, not a high bias. Refit weekly; report raw vs calibrated grading for 2 weeks.
- CLV tracking: from clv import stamp_entry, stamp_close, summarize. On every pricing run call stamp_entry(doc, ts) for each prop doc (records entry_* the first time the RAW model verdict is play/lean, never overwritten). On every run before start call stamp_close(doc, ts) (last pre-start capture = close). Report clv_pts / clv_prob by market each run. Same idea for Blake's plays: pclose (props) and close/clv fields for spread/total/ML bets.
- Everything is data (Blake 11/16): no recommended sizes on model props, game leans or Blake's bets — log verdict, entry, close, result, CLV only.

v3 (11/30/2026) — NFL retune (price.py):
- Diagnosis (1,725 graded NFL props wk8-12 + walk-forward model backtest wk3-12): the -29u came from (1) one-sided/unpriced lines making fake edges — picks on one-side-priced props went 127-156 (-44.5u); (2) markets where our disagreement with the line has no predictive value.
- price() now returns model_verdict (raw call, always kept for grading), verdict (what we act on), price_quality two-way|one-way|none, gated.
- Verdict play/lean only when BOTH sides are priced at the same line. Book % uses a minimum 4.5% hold (best-of-books pairs understate the vig).
- GATED (data only) NFL markets: Completions, Pass Yds, Pass Att, Anytime TD, Rush Att. Still projected, priced and graded on the raw verdict. Ungate when model-vs-line signal (corr of median−line with actual−line) is positive at p<0.10 on 100+ new two-way lines.
- Live: Receptions, Rec Yds (weak signal — watch), Rush Yds, Pass TDs. Under the new rules wk8-12 two-way picks in these were 127-95 (+18.5u) — in-sample, confirm on wk13+.
- Market health table: ledger meta/model_health (refresh monthly from graded props).

v4 (12/8/2026) — gating update (price.py GATED):
- NFL: Rec Yds moved to GATED (data only): signal -0.02 (p=0.70) on 452 lined wk8-12 and +0.10 (p=0.78, n=11) wk13 OOS; all-time picks -19.8u.
- NFL Rush Yds stays LIVE but on WATCH: wk8-12 signal +0.13 (p=0.05, n=234) vs wk13 OOS -0.75 (n=9, picks 0-7 -7.0u). Re-test after wk15.
- NFL still live: Receptions (wk13 OOS picks 38-28 +7.7u, signal +0.03 p=0.77), Pass TDs (wk13 picks 0-3), Rush Yds (watch). v3's in-sample +18.5u for the live set did not confirm in wk13 (-2.7u).
- NBA: ALL markets GATED. 1,008 graded lined props 11/16-12/7: model-vs-book signal +0.03 (p=0.37); 12/1-7 -0.01; Brier model 0.253 vs book 0.248; overconfident at tails.
- NBA projection medians (17,029 graded proj rows): Points/PRA over-median 46-51%, middle-50% coverage 50-56% (fine); Rebounds coverage 63-65% (intervals too wide); Assists over-median 38-43% (median ~high); 3PM over-median 33-35%, coverage 39-41% (discrete low counts + the +0.28 intercept). Refit deferred while gated; refit needs sims at half-lines, not medians.
- Ungate rule (all markets): signal positive at p<0.10 on 100+ new two-way lines.
