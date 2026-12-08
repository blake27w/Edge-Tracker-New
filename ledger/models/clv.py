"""Closing-line value (CLV) for Edge Tracker props and plays.
Entry = the line/price when a prop FIRST became play/lean (fields entry_*); close = last capture before start (close_*).
  clv_pts  = line points in our favor (Over: close-entry; Under: entry-close)
  clv_prob = no-vig book prob of our side at close minus at entry, same line only (else None)
Usage:
  stamp_entry(doc, ts)   -> call when a doc's raw model verdict first becomes play/lean (no-op if entry exists)
  stamp_close(doc, ts)   -> call on the last pre-start capture (overwrite on later pre-start captures)
  summarize(docs)        -> CLV record by league/market and win% split by clv sign
"""
import collections
def _imp(o): return 100/(o+100) if o > 0 else -o/(-o+100)
def side_prob(doc):
    oo, ou = doc.get('odds_o'), doc.get('odds_u'); s = doc.get('side')
    if oo is None or ou is None: return None
    po = _imp(oo)/(_imp(oo)+_imp(ou)); return po if s in ('Over', 'Yes') else 1-po
def stamp_entry(doc, ts):
    if doc.get('entry_line') is not None: return doc
    if (doc.get('model_verdict') or doc.get('verdict')) not in ('play', 'lean'): return doc
    doc.update(entry_ts=ts, entry_side=doc.get('side'), entry_line=doc.get('line'), entry_p=side_prob(doc),
               entry_odds=doc.get('odds_o') if doc.get('side') in ('Over', 'Yes') else doc.get('odds_u'))
    return doc
def stamp_close(doc, ts):
    if doc.get('entry_line') is None: return doc
    doc.update(close_ts=ts, close_line=doc.get('line'), close_odds=doc.get('odds_o') if doc['entry_side'] in ('Over', 'Yes') else doc.get('odds_u'))
    s = 1 if doc['entry_side'] in ('Over', 'Yes') else -1
    doc['clv_pts'] = round(s*(doc['close_line']-doc['entry_line']), 2) if doc['entry_side'] != 'Yes' else 0.0
    cp = side_prob(doc) if doc.get('side') == doc['entry_side'] else None
    doc['clv_prob'] = round(cp-doc['entry_p'], 3) if (cp is not None and doc.get('entry_p') is not None and doc['close_line'] == doc['entry_line']) else None
    return doc
def summarize(docs):
    out = collections.defaultdict(lambda: dict(n=0, pos=0, neg=0, flat=0, w_pos=[0, 0], w_neg=[0, 0]))
    for d in docs:
        if d.get('clv_pts') is None: continue
        k = (d['league'], d['market']); o = out[k]; o['n'] += 1
        c = d['clv_pts'] if d['clv_pts'] != 0 else (d.get('clv_prob') or 0)
        key = 'pos' if c > 0 else 'neg' if c < 0 else 'flat'; o[key] += 1
        if d.get('result') in ('W', 'L') and key != 'flat':
            o['w_'+key][0 if d['result'] == 'W' else 1] += 1
    return dict(out)
