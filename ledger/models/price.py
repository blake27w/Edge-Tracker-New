import re, numpy as np, pandas as pd
imp=lambda o: 100/(o+100) if o>0 else -o/(-o+100)
slug=lambda s: re.sub('[^a-z0-9]','',s.lower())
def verdict_of(e): return "play" if e>=.08 else "lean" if e>=.04 else "pass"
# v3 (11/30/2026) — NFL retune. Diagnosis on 1,725 graded NFL props (wk8-12) + walk-forward model backtest wk3-12:
#  * The model's disagreement with the line has NO predictive value (or negative) in these markets -> data only:
GATED = {"NFL": {"Completions": "QB volume: model-vs-line signal -0.19 (57 lined), 11-20 -10.3u; no variant tested beat the line",
                 "Pass Yds": "QB volume: model-vs-line signal -0.16 (85 lined), 25-31 -8.9u; no variant tested beat the line",
                 "Pass Att": "QB volume: model-vs-line signal -0.11 (53 lined), 12-13 -2.1u",
                 "Anytime TD": "calibrated overall but no edge vs book: model-minus-book signal -0.09 (318), picks 7-28 -8.9u; one-way prices",
                 "Rush Att": "model-vs-line signal -0.06 (90 lined), 24-28 -7.1u; log-loss worse than a 50/50 guess",
                 # v4 (12/8/2026) — wk13 out-of-sample check of the v3 'live' markets (two-way lines only):
                 "Rec Yds": "v4: no signal on 452 lined wk8-12 (-0.02, p=0.70) and wk13 OOS (+0.10, p=0.78, n=11); all-time model picks -19.8u"},
         # Rush Yds stays live: wk8-12 signal +0.13 (p=0.05, n=234) outweighs wk13 OOS -0.75 (n=9, picks 0-7) — WATCH, re-test after wk15.
         # v4 (12/8/2026) — NBA: on 1,008 graded lined props 11/16-12/7 the model's disagreement with the book has no
         # predictive value (corr of p_model-p_book with outcome-p_book = +0.03, p=0.37; 12/1-12/7 = -0.01). Brier: model 0.253
         # vs book 0.248. Overconfident at the tails (predicted 0.64 -> 0.48 actual; 0.36 -> 0.42). Data only until ungated.
         "NBA": {m: "v4: NBA model-vs-book signal +0.03 (p=0.37, n=1,008 lined props 11/16-12/7), Brier model 0.253 vs book 0.248; overconfident at tails"
                 for m in ("Points", "Rebounds", "Assists", "3PM", "PRA")}}
# Ungate rule (all leagues): model-vs-line signal positive at p<0.10 on 100+ NEW two-way lines in that market.
#  * One-sided / unpriced lines produced fake edges: picks on one-side-priced props went 127-156 (-44.5u) — more than the
#    whole model loss. Verdicts now need BOTH sides priced at the same line; hold is floored at 4.5% (best-of-books
#    pairs understate the vig). Everything else stays tracked: model_verdict keeps the raw call for honest grading.
MIN_HOLD = 1.045
def price(sm, lines, td, idp, start, game, book, U, p_over, flags={}, league="NFL"):
    docs=[]; G=GATED.get(league, {})
    for pl,mk,line,oo,ou in lines:
        r=sm[(sm.player==pl)&(sm.market==mk)]
        if r.empty: print('missing',pl,mk); continue
        r=r.iloc[0]; po=p_over(r,line)
        if oo is not None and ou is not None:
            s=imp(oo)+imp(ou); bo=imp(oo)/max(s,MIN_HOLD); bu=imp(ou)/max(s,MIN_HOLD); pq="two-way"
        elif oo is not None or ou is not None:
            bo=imp(oo)/MIN_HOLD if oo is not None else 1-imp(ou)/MIN_HOLD; bu=1-bo; pq="one-way"
        else:
            bo=bu=0.5; pq="none"
        eo,eu=po-bo,(1-po)-bu
        side="Over" if eo>=eu else "Under"; e=max(eo,eu); ps=po if side=="Over" else 1-po; bp=bo if side=="Over" else bu
        raw=verdict_of(e); v=raw; notes=[]
        if mk in G: v="pass"; notes.append(f"GATED market (data only): {G[mk]}")
        if pq!="two-way" and v!="pass": v="pass"; notes.append(f"PRICE {pq.upper()}: no verdict without both sides priced at this line")
        if pl in flags: v="pass"; notes.append(flags[pl])
        med=None if pd.isna(r['median']) else round(float(r['median']),1)
        if mk=="Pass TDs": med=round(float(r['mean']),2)
        docs.append(dict(id=f"{idp}-{slug(pl)}-{slug(mk)}",league=league,start=start,game=game,team=r.team,opp=r.opp,player=pl,market=mk,
          side=side,line=line,odds_o=oo,odds_u=ou,open_line=line,book=book,our_med=med,
          our_p25=None if pd.isna(r.p25) else round(float(r.p25),1),our_p75=None if pd.isna(r.p75) else round(float(r.p75),1),
          p_over=round(po,3),p_side=round(ps,3),book_p=round(bp,3),edge=round(e,3),model_verdict=raw,verdict=v,price_quality=pq,
          gated=mk in G,size="",note=" · ".join(notes),updated=U))
    for pl,o in td:
        r=sm[(sm.player==pl)&(sm.market=="Anytime TD")]
        if r.empty: print('missing TD',pl); continue
        r=r.iloc[0]; bp=imp(o)/1.07; e=float(r.p_td)-bp; raw=verdict_of(e); v=raw; notes=["Book % has ~7% hold removed (one-way market)"]
        if "Anytime TD" in G: v="pass"; notes.append(f"GATED market (data only): {G['Anytime TD']}")
        if pl in flags: v="pass"; notes.append(flags[pl])
        docs.append(dict(id=f"{idp}-{slug(pl)}-anytd",league=league,start=start,game=game,team=r.team,opp=r.opp,player=pl,market="Anytime TD",
          side="Yes",line=0.5,odds_o=o,odds_u=None,open_line=0.5,book=book,our_med=None,our_p25=None,our_p75=None,
          p_over=round(float(r.p_td),3),p_side=round(float(r.p_td),3),book_p=round(bp,3),edge=round(e,3),model_verdict=raw,verdict=v,
          price_quality="one-way",gated="Anytime TD" in G,size="",note=" · ".join(notes),updated=U))
    return pd.DataFrame(docs)
