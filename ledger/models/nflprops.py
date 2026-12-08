"""NFL player prop projections.
Opportunity (team volume x player share, game-script adjusted) x efficiency (shrunk to position)
x opponent factor (shrunk), Monte Carlo for over/under probabilities.
"""
import pandas as pd, numpy as np, warnings
warnings.filterwarnings("ignore")
import os
S = os.environ.get("EDGE_DIR", "./edge").rstrip("/") + "/"
RNG = np.random.default_rng(7)
N = 20000
DEFW = 1.0   # global multiplier
DW_REC, DW_RUSH, DW_PASS = 0.25, 1.0, 0.5   # W4-8 2026 backtest: rec adj hurt MAE, rush adj helped

def load():
    st = pd.concat([pd.read_csv(S+"dl/p/stats_player_week_2025.csv", low_memory=False),
                    pd.read_csv(S+"dl/p/stats_player_week_2026.csv", low_memory=False)])
    st = st[st.season_type == "REG"]
    g = pd.read_csv(S+"sched/games.csv")
    g = g[g.season.isin([2025, 2026]) & (g.game_type == "REG")]
    pbp = pd.read_csv(S+"pbp/pbp26new.csv.gz", low_memory=False, usecols=[
        "season", "week", "game_id", "posteam", "defteam", "receiver_player_id", "rusher_player_id", "passer_player_id",
        "complete_pass", "receiving_yards", "rush_attempt", "rushing_yards", "pass_attempt", "sack", "passing_yards"])
    sn = pd.read_csv(S+"dl/p/snap_counts_2026.csv")
    inj = pd.read_csv(S+"dl/p/injuries_2026.csv")
    return st, g, pbp, sn, inj

def team_games(g):
    """one row per team-game with expected margin (team perspective) and implied total"""
    rows = []
    for _, r in g.iterrows():
        sl, tl = r.spread_line, r.total_line   # spread_line > 0 => home favored
        for team, opp, m in [(r.home_team, r.away_team, sl), (r.away_team, r.home_team, -sl)]:
            rows.append(dict(season=r.season, week=r.week, game_id=r.game_id, team=team, opp=opp,
                             exp_margin=m, implied=(tl/2 + m/2) if pd.notna(tl) else np.nan))
    return pd.DataFrame(rows)

def fit_script(st, tg):
    """team dropbacks / carries as function of expected margin (from 2025 + 2026 played games)"""
    t = st.groupby(["season", "week", "team"]).agg(att=("attempts", "sum"), sk=("sacks_suffered", "sum"),
                                                   car=("carries", "sum")).reset_index()
    t["db"] = t.att + t.sk
    m = t.merge(tg, on=["season", "week", "team"]).dropna(subset=["exp_margin"])
    b_db = np.polyfit(m.exp_margin, m.db, 1)[0]
    b_car = np.polyfit(m.exp_margin, m.car, 1)[0]
    b_imp_db = np.polyfit(m.implied, m.db, 1)[0]
    return dict(b_db=b_db, b_car=b_car), t

def wmean(x, w):
    x, w = np.asarray(x, float), np.asarray(w, float)
    return (x*w).sum()/w.sum() if w.sum() else np.nan

def project(season, week, games, st, g, pbp, sn, inj, out_ids=None, injury_week=None):
    """games: list of (away, home, spread_home_favored, total). Uses only data before (season, week)."""
    hist = st[(st.season < season) | ((st.season == season) & (st.week < week))]
    cur = hist[hist.season == season]
    tg = team_games(g)
    coef, tteam = fit_script(hist, tg)
    tteam = tteam[(tteam.season == season) & (tteam.week < week)]
    tteam = tteam.merge(tg, on=["season", "week", "team"], how="left")
    lg = cur.copy()
    # ---- league / position efficiency priors (both seasons, weight current more)
    pos_rec = hist.groupby("position").agg(t=("targets", "sum"), r=("receptions", "sum"), y=("receiving_yards", "sum"),
                                          td=("receiving_tds", "sum"))
    pos_rec["cr"] = pos_rec.r/pos_rec.t; pos_rec["ypr"] = pos_rec.y/pos_rec.r; pos_rec["tdpt"] = pos_rec.td/pos_rec.t
    pos_rush = hist.groupby("position").agg(c=("carries", "sum"), y=("rushing_yards", "sum"), td=("rushing_tds", "sum"))
    pos_rush["ypc"] = pos_rush.y/pos_rush.c; pos_rush["tdpc"] = pos_rush.td/pos_rush.c
    qb = hist[hist.position == "QB"]
    lg_cmp = qb.completions.sum()/qb.attempts.sum(); lg_ypc = qb.passing_yards.sum()/qb.completions.sum()
    lg_pass_td = qb.passing_tds.sum()/qb.attempts.sum()
    # ---- defense factors (current season, shrunk)
    dc = cur.copy(); dc["pg"] = dc.position.where(dc.position.isin(["WR", "TE", "RB"]), "OTH")
    drec = dc.groupby(["opponent_team", "pg"]).agg(t=("targets", "sum"), y=("receiving_yards", "sum"), r=("receptions", "sum")).reset_index()
    lgr = dc.groupby("pg").agg(t=("targets", "sum"), y=("receiving_yards", "sum"), r=("receptions", "sum"))
    def dfac_rec(opp, pg):
        row = drec[(drec.opponent_team == opp) & (drec.pg == pg)]
        if row.empty or pg not in lgr.index: return 1.0, 1.0
        k = 60; L = lgr.loc[pg]; ypt_l = L.y/L.t; cr_l = L.r/L.t
        ypt = (row.y.iloc[0] + k*ypt_l)/(row.t.iloc[0] + k); cr = (row.r.iloc[0] + k*cr_l)/(row.t.iloc[0] + k)
        fy = float(np.clip((ypt/ypt_l)/(cr/cr_l), .85, 1.15)); fc = float(np.clip(cr/cr_l, .92, 1.08))
        return 1 + DEFW*DW_REC*(fy - 1), 1 + DEFW*DW_REC*(fc - 1)
    drush = dc.groupby("opponent_team").agg(c=("carries", "sum"), y=("rushing_yards", "sum"))
    ypc_l = dc.rushing_yards.sum()/dc.carries.sum()
    def dfac_rush(opp):
        if opp not in drush.index: return 1.0
        k = 120; r = drush.loc[opp]; return 1 + DEFW*DW_RUSH*(float(np.clip(((r.y + k*ypc_l)/(r.c + k))/ypc_l, .8, 1.2)) - 1)
    dpass = dc[dc.position == "QB"].groupby("opponent_team").agg(a=("attempts", "sum"), y=("passing_yards", "sum"), c=("completions", "sum"))
    ypa_l = dpass.y.sum()/dpass.a.sum()
    def dfac_pass(opp):
        if opp not in dpass.index: return 1.0
        k = 200; r = dpass.loc[opp]; return 1 + DEFW*DW_PASS*(float(np.clip(((r.y + k*ypa_l)/(r.a + k))/ypa_l, .85, 1.15)) - 1)
    # ---- per-catch / per-carry / per-completion yard pools (for distribution shape)
    pos_map = hist.drop_duplicates("player_id").set_index("player_id").position
    pr = pbp[(pbp.complete_pass == 1) & pbp.receiver_player_id.notna()]
    pr = pr.assign(pos=pr.receiver_player_id.map(pos_map))
    pool_rec = {p: pr[pr.pos == p].receiving_yards.dropna().values for p in ["WR", "TE", "RB"]}
    prr = pbp[(pbp.rush_attempt == 1) & pbp.rusher_player_id.notna()]
    prr = prr.assign(pos=prr.rusher_player_id.map(pos_map))
    pool_rush = {p: prr[prr.pos == p].rushing_yards.dropna().values for p in ["RB", "QB", "WR"]}
    pool_cmp = pbp[(pbp.complete_pass == 1)].passing_yards.dropna().values
    # ---- snaps (to drop garbage partial games from share calc)
    out_ids = set(out_ids or [])
    if injury_week is not None:
        ij = inj[(inj.season == season) & (inj.week == injury_week) & inj.report_status.isin(["Out", "Doubtful"])]
        out_ids |= set(ij.gsis_id)
    res = []
    for away, home, sp, tot in games:
        for team, opp, m in [(home, away, sp), (away, home, -sp)]:
            implied = tot/2 + m/2
            tt = tteam[tteam.team == team].sort_values("week")
            if tt.empty: continue
            w = np.where(tt.week >= tt.week.max()-2, 1.5, 1.0)
            db_avg = wmean(tt.att + tt.sk, w); car_avg = wmean(tt.car, w); m_avg = wmean(tt.exp_margin.fillna(0), w)
            imp_avg = wmean(tt.implied.fillna(implied), w)
            db_exp = db_avg + coef["b_db"]*(m - m_avg)
            car_exp = car_avg + coef["b_car"]*(m - m_avg)
            pl = cur[cur.team == team]
            tw = tt.set_index("week")
            team_tgt = cur[cur.team == team].groupby("week").targets.sum()
            team_car = cur[cur.team == team].groupby("week").carries.sum()
            last2 = sorted(tt.week)[-2:]
            players = []
            for pid, d in pl.groupby("player_id"):
                if not set(d.week) & set(last2): continue
                d = d.sort_values("week"); ww = np.where(d.week >= tt.week.max()-2, 1.5, 1.0)
                tsh = wmean(d.targets/d.week.map(team_tgt), ww)
                csh = wmean(d.carries/d.week.map(team_car), ww)
                players.append(dict(pid=pid, name=d.player_display_name.iloc[-1], pos=d.position.iloc[-1], tsh=tsh, csh=csh,
                                    att=wmean(d.attempts, ww), games=len(d), out=pid in out_ids))
            P = pd.DataFrame(players)
            if P.empty: continue
            # hand ~80% of an out player's targets/carries to active teammates, proportional to their share
            # (QB out: no redistribution of carries/targets needed beyond normal)
            for col in ["tsh", "csh"]:
                lost = P.loc[P.out & (P.pos != "QB"), col].sum()*0.8
                act = ~P.out
                if lost > 0 and P.loc[act, col].sum() > 0:
                    P.loc[act, col] *= 1 + lost/P.loc[act, col].sum()
            P = P[~P.out]
            if P.empty: continue
            # renormalise shares so active players can't exceed what the team gave last weeks
            for col in ["tsh", "csh"]:
                s = P[col].sum()
                if s > 0.98: P[col] *= 0.98/s
            # team targets ~ dropbacks*(1-sack rate)*target rate on attempts
            tgt_rate = cur[cur.team == team].targets.sum()/max(1, (tt.att).sum())
            sack_rate = tt.sk.sum()/max(1, (tt.att + tt.sk).sum())
            att_exp = db_exp*(1 - sack_rate)
            team_tgts = att_exp*tgt_rate
            pts_fac = np.clip(implied/22.5, .6, 1.5)
            for _, p in P.iterrows():
                hp = hist[hist.player_id == p.pid].copy()
                hp[hp.select_dtypes('number').columns] = hp.select_dtypes('number').astype(float)
                numc = hp.select_dtypes('number').columns.drop(['season', 'week'], errors='ignore')
                hp.loc[hp.season < season, numc] = hp.loc[hp.season < season, numc]*0.4   # prior season counts 40%
                out = dict(team=team, opp=opp, player=p["name"], pos=p.pos, pid=p.pid, implied=round(implied, 1))
                # ---- receiving
                if p.tsh > 0.03 and p.pos in ["WR", "TE", "RB"]:
                    mu_t = team_tgts*p.tsh
                    tt_, rr, yy = hp.targets.sum(), hp.receptions.sum(), hp.receiving_yards.sum()
                    pr_ = pos_rec.loc[p.pos]
                    cr = (rr + 40*pr_.cr)/(tt_ + 40)
                    ypr = (yy + 75*pr_.ypr)/(rr + 75)   # 2014-25: hot starters keep ~1/3 of yds-per-target gains
                    fy, fc = dfac_rec(opp, p.pos)
                    cr = min(cr*fc, .92); ypr = ypr*fy
                    r_disp = 6.0
                    lam = RNG.gamma(r_disp, mu_t/r_disp, N); tg = RNG.poisson(lam)
                    rec = RNG.binomial(tg, cr)
                    pool = pool_rec[p.pos]; scale = ypr/pool.mean()
                    yds = np.array([RNG.choice(pool, k).sum()*scale if k else 0 for k in rec[:4000]])
                    out.update(tgt=mu_t, rec_sims=rec, recyd_sims=yds)
                    tdr = (hp.receiving_tds.sum() + 40*pr_.tdpt)/(tt_ + 40)
                    out["rec_td_lam"] = mu_t*tdr*pts_fac
                # ---- rushing
                if p.csh > 0.05:
                    mu_c = car_exp*p.csh
                    cc, cy = hp.carries.sum(), hp.rushing_yards.sum()
                    pp = pos_rush.loc[p.pos] if p.pos in pos_rush.index else pos_rush.loc["RB"]
                    ypc = (cy + 150*pp.ypc)/(cc + 150)*dfac_rush(opp)
                    lam = RNG.gamma(8, mu_c/8, N); car = RNG.poisson(lam)
                    pool = pool_rush.get(p.pos, pool_rush["RB"]); scale = ypc/pool.mean()
                    yds = np.array([RNG.choice(pool, k).sum()*scale if k else 0 for k in car[:4000]])
                    out.update(car=mu_c, car_sims=car, rushyd_sims=yds)
                    tdc = (hp.rushing_tds.sum() + 80*pp.tdpc)/(cc + 80)
                    out["rush_td_lam"] = mu_c*tdc*pts_fac
                # ---- passing
                if p.pos == "QB" and p.att > 15:
                    a_, c_, y_ = hp.attempts.sum(), hp.completions.sum(), hp.passing_yards.sum()
                    cmp = (c_ + 150*lg_cmp)/(a_ + 150)
                    ypcmp = (y_ + 120*lg_ypc)/(c_ + 120)*dfac_pass(opp)
                    att = np.maximum(RNG.normal(att_exp-0.8, 9.5, N).round(), 10).astype(int)
                    comp = RNG.binomial(att, cmp)
                    scale = 0.98*ypcmp/pool_cmp.mean()
                    gv = RNG.lognormal(0, 0.12, 4000)
                    yds = np.array([RNG.choice(pool_cmp, k).sum()*scale*gv[i] for i, k in enumerate(comp[:4000])])
                    tdpa = (hp.passing_tds.sum() + 300*lg_pass_td)/(a_ + 300)
                    out.update(att_sims=att, cmp_sims=comp, passyd_sims=yds, pass_td_lam=att_exp*tdpa*pts_fac)
                res.append(out)
    return res

# Projection calibration fit on W4-8 2026 backtest (actual = b + a*projected). Slopes < 1: the raw model
# overrates players projected high (e.g. 80+ yd WRs projected 92.9, actual 80.2) and underrates low ones.
CAL = {"Completions": (0.6, 0.4*20.5), "Pass Att": (0.6, 0.4*31.5), "Pass Yds": (0.6, 0.4*225.0),
       "Rec Yds": (0.884, 5.33), "Receptions": (0.861, 0.52), "Rush Att": (0.889, 1.30), "Rush Yds": (0.895, 4.48)}
def _cal(mk, s):
    if mk not in CAL: return s
    a, b = CAL[mk]; m = float(np.mean(s))
    return s*((b + a*m)/m) if m > 0 else s

def summarize(res):
    rows = []
    for o in res:
        base = dict(team=o["team"], opp=o["opp"], player=o["player"], pos=o["pos"])
        for key, mk in [("rec_sims", "Receptions"), ("recyd_sims", "Rec Yds"), ("rushyd_sims", "Rush Yds"), ("car_sims", "Rush Att"),
                        ("passyd_sims", "Pass Yds"), ("cmp_sims", "Completions"), ("att_sims", "Pass Att")]:
            if key in o:
                s = _cal(mk, o[key]); rows.append(dict(base, market=mk, median=float(np.median(s)), mean=float(np.mean(s)),
                                             p25=float(np.percentile(s, 25)), p75=float(np.percentile(s, 75)), sims=s))
        lam = o.get("rec_td_lam", 0) + o.get("rush_td_lam", 0)
        lam = 0.79*lam**0.81 if lam > 0 else 0   # calibrated W4-8 2026
        if lam > 0.05: rows.append(dict(base, market="Anytime TD", median=np.nan, mean=lam, p25=np.nan, p75=np.nan,
                                        sims=None, p_td=1-np.exp(-lam)))
        if "pass_td_lam" in o:
            rows.append(dict(base, market="Pass TDs", median=np.nan, mean=o["pass_td_lam"], p25=np.nan, p75=np.nan, sims=None,
                             lam=o["pass_td_lam"]))
    return pd.DataFrame(rows)

def p_over(row, line):
    if row.market == "Anytime TD": return row.p_td
    if row.market == "Pass TDs":
        from math import exp, factorial
        k = int(np.floor(line)); lam = row.lam
        return 1 - sum(exp(-lam)*lam**i/factorial(i) for i in range(k+1))
    s = row.sims; return float((s > line).mean())
