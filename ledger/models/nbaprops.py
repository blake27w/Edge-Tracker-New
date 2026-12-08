"""NBA player prop projections: minutes x per-minute rates x pace/opponent, Monte Carlo."""
import pandas as pd, numpy as np, warnings
warnings.filterwarnings("ignore")
import os
S = os.environ.get("EDGE_DIR", "./edge").rstrip("/") + "/"
RNG = np.random.default_rng(11)
N = 20000
STATS = ["points", "rebounds", "assists", "three_point_field_goals_made"]
# dispersion (gamma shape on per-game rate) and minutes sd, tuned in backtest
SHAPE = dict(points=6.5, rebounds=9.0, assists=7.0, three_point_field_goals_made=5.0)
MIN_SD_FRAC = 0.16
REDIST = 0.25   # backtest: 0.3 best minutes MAE (4.81 vs 4.88 none)

def load():
    cols = ["game_id", "season", "season_type", "game_date", "athlete_id", "athlete_display_name", "team_abbreviation",
            "opponent_team_abbreviation", "minutes", "did_not_play", "starter", "home_away",
            "field_goals_attempted", "free_throws_attempted", "offensive_rebounds", "turnovers"] + STATS
    p = pd.concat([pd.read_parquet(S+"dl/p/player_box_2026.parquet", columns=cols),
                   pd.read_parquet(S+"dl/p/player_box_2027.parquet", columns=cols)])
    p = p[p.season_type == 2].copy()
    p["game_date"] = pd.to_datetime(p.game_date)
    p["minutes"] = pd.to_numeric(p.minutes, errors="coerce")
    p["played"] = (p.minutes > 0) & (p.did_not_play != True)
    return p

def team_tables(h):
    """team-game possessions and stats allowed"""
    q = h[h.played].groupby(["game_id", "season", "game_date", "team_abbreviation", "opponent_team_abbreviation"]).agg(
        fga=("field_goals_attempted", "sum"), fta=("free_throws_attempted", "sum"), orb=("offensive_rebounds", "sum"),
        tov=("turnovers", "sum"), **{s: (s, "sum") for s in STATS}).reset_index()
    q["poss"] = q.fga - q.orb + q.tov + 0.44*q.fta
    return q

def project(date, games, p, prior_season=2026, cur_season=2027, out_names=()):
    """games: list of (away_abbr, home_abbr). Uses data strictly before date."""
    date = pd.Timestamp(date)
    h = p[p.game_date < date]
    cur = h[h.season == cur_season]; pri = h[h.season == prior_season] if prior_season else h.iloc[0:0]
    tq = team_tables(h)
    tc = tq[tq.season == cur_season]; tp = tq[tq.season == prior_season]
    lg_pace = tq[tq.season == cur_season].poss.mean() if len(tc) > 60 else tq.poss.mean()
    def pace(team):
        a = tc[tc.team_abbreviation == team].poss; b = tp[tp.team_abbreviation == team].poss
        k = 8
        return ((a.sum() + k*(b.mean() if len(b) else lg_pace))/(len(a) + k))
    # opponent allowed per possession, shrunk to league
    allowed = tq.groupby(["season", "opponent_team_abbreviation"])[STATS + ["poss"]].sum()
    lg_rate = {s: tq[s].sum()/tq.poss.sum() for s in STATS}
    def dfac(opp, s):
        num = den = 0.0
        for season, wgt in [(cur_season, 1.0), (prior_season, 0.35)]:
            if (season, opp) in allowed.index:
                r = allowed.loc[(season, opp)]; num += wgt*r[s]; den += wgt*r.poss
        k = 600  # possessions of league-average prior
        return float(np.clip(((num + k*lg_rate[s])/(den + k))/lg_rate[s], .9, 1.1))
    res = []
    for away, home in games:
        for team, opp in [(away, home), (home, away)]:
            ct = cur[cur.team_abbreviation == team]
            gl = ct.sort_values("game_date").game_id.unique()
            if len(gl) == 0:
                ct = pri[pri.team_abbreviation == team]; gl = ct.sort_values("game_date").game_id.unique()
                if len(gl) == 0: continue
            last2 = set(gl[-2:])
            pace_fac = ((pace(team) + pace(opp))/2)/lg_pace
            cand = []
            for pid, d in ct.groupby("athlete_id"):
                name = d.athlete_display_name.iloc[-1]
                dp = d[d.played].sort_values("game_date")
                if not (set(dp.game_id) & last2): continue
                # minutes: recency-weighted current season, prior-season fill when few games
                w = 0.85**np.arange(len(dp))[::-1]
                m_cur = (dp.minutes*w).sum()/w.sum() if len(dp) else 0
                pp = pri[(pri.athlete_id == pid) & pri.played]
                m_pri = pp.minutes.tail(20).mean() if len(pp) else m_cur
                k = 2.0
                mins = (m_cur*w.sum() + k*m_pri)/(w.sum() + k)
                cand.append(dict(pid=pid, name=name, dp=dp, pp=pp, mins=mins, out=name in out_names))
            # give ~90% of out players' minutes to the active rotation, proportional to minutes, capped at 40
            lost = sum(c["mins"] for c in cand if c["out"])*REDIST
            act = [c for c in cand if not c["out"]]
            for _ in range(3):
                room = [c for c in act if c["mins"] < 40 and c["mins"] >= 8]
                tot = sum(c["mins"] for c in room)
                if lost <= 0.1 or tot == 0: break
                give = {id(c): lost*c["mins"]/tot for c in room}
                lost = 0
                for c in room:
                    new = min(40.0, c["mins"] + give[id(c)]); lost += c["mins"] + give[id(c)] - new; c["mins"] = new
            for c in act:
                pid, name, dp, pp, mins = c["pid"], c["name"], c["dp"], c["pp"], c["mins"]
                if mins < 10: continue
                row = dict(team=team, opp=opp, player=name, pid=pid, min=mins)
                tot_min_c = dp.minutes.sum(); tot_min_p = pp.minutes.sum()
                msd = max(2.5, MIN_SD_FRAC*mins)
                msim = np.clip(RNG.normal(mins, msd, N), 0, 44)
                for s in STATS:
                    lg_pm = (pri[s].sum() + cur[s].sum())/max(1, pri.minutes.sum() + cur.minutes.sum())
                    rp = pp[s].sum()/tot_min_p if tot_min_p > 0 else lg_pm
                    # blend: current season minutes, prior season (weight 0.5 of up to 600 min), league (60 min)
                    kp = min(tot_min_p, 600)*0.5
                    rate = (dp[s].sum() + kp*rp + 60*lg_pm)/(tot_min_c + kp + 60)
                    rate *= pace_fac*dfac(opp, s)
                    mu = rate*msim
                    lam = RNG.gamma(SHAPE[s], mu/SHAPE[s])
                    row[s] = RNG.poisson(lam)
                row["pra"] = row["points"] + row["rebounds"] + row["assists"]
                res.append(row)
    return res

MK = {"points": "Points", "rebounds": "Rebounds", "assists": "Assists", "three_point_field_goals_made": "3PM", "pra": "PRA"}

# Projection calibration (v2, 11/16/2026): actual = b + a*projected median, fit on 1,342 graded rows per market
# (11/2-11/15 2026-27 proj docs). Raw model ran LOW on every market (mean actual - median: PTS +0.65, REB +0.24,
# AST +0.34, 3PM +0.30, PRA +0.37) and slopes > 1 (high projections under-shot most). Time-split check
# (fit 11/2-11/10, test 11/11-11/15) cut REB/AST/3PM bias to ~0.1; PTS/PRA bias only partly removed.
# Applied as an affine map on the sims (s*a + b, floored at 0). Set CAL_ON=False to get the v1 model.
CAL_ON = True
CAL = {"Points": (1.143, -1.25), "Rebounds": (1.119, -0.32), "Assists": (1.049, 0.19), "3PM": (1.018, 0.28), "PRA": (1.092, -1.62)}
def _cal(mk, s):
    if not CAL_ON or mk not in CAL: return s
    a, b = CAL[mk]; return np.maximum(s*a + b, 0)

def summarize(res):
    rows = []
    for o in res:
        for k, mk in MK.items():
            s = _cal(mk, o[k])
            rows.append(dict(team=o["team"], opp=o["opp"], player=o["player"], min=o["min"], market=mk,
                             median=float(np.median(s)), mean=float(np.mean(s)), p25=float(np.percentile(s, 25)),
                             p75=float(np.percentile(s, 75)), sims=s))
    return pd.DataFrame(rows)

def p_over(row, line): return float((row.sims > line).mean())
