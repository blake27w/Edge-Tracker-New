# Ledger

The "Edge Tracker Ledger" was a claude.ai artifact that kept, per collection, the
market records a daily line-check produced and the handicapping models behind
them. D116 (2026-12-08) brings that material into this repo and into Supabase
(`ledger_docs`); the artifact stops being a system of record.

## Layout

| path | what |
|---|---|
| `models/` | The seven model files from the artifact, copied verbatim (`README.txt` describes them): `price.py` (fair-price / de-vig), `clv.py` (closing-line value), `nflprops.py`, `nbaprops.py`, `nbaprops_v1.py` (prop projections), `fetch_data.sh`. Not edited here. |
| `export/*.jsonl.gz` | The public collections, one gzipped JSONL file each. Built by `export/build-export.mjs`. |
| `export/build-export.mjs` | Rebuilds the exports from a per-doc JSON dump (`<src>/<collection>/<id>.json`): `node ledger/export/build-export.mjs <source-dir>`. Deterministic (sorted by `doc_id`, fixed gzip header). |
| `private/` | **Gitignored.** The owner's `plays` and `clv` collections (stakes, books, tickets). Arrives as `ledger-private.tar.gz`, extracted at the repo root. `git ls-files ledger/private` must always print nothing. |

## Collections

Every line in an export is `{"collection","doc_id","data":{…},"version","updated_at"}`.
The artifact dump carried no document-level version or timestamp, so `version`
and `updated_at` are `null` in this pass; the document's own `updated` field
(where present) lives inside `data`.

| collection | docs | holds |
|---|---:|---|
| `board` | 2,587 | one record per game: open/current line, splits summary, the cause of a move, verdict, final, grading notes |
| `proj` | 324 | model projections per game — player rows with projected vs actual, injury notes, flags, grading |
| `splits` | 58 | public-splits captures per date and book (bets % / handle % per side), with money-side vs public-side records |
| `discrepancies` | 33 | cross-book line discrepancies: the sides, the sources, the explanation, how it graded |
| `meta` | 2 | `freshness` (per-source fetch stamps and staleness for the last run) and `model_health` |
| **total** | **3,004** | from `build-export.mjs` on the 2026-12-08 dump |

Not exported yet (second pass): `lines` and `props` — about 13.2k docs.

## Redaction (the repo is public)

`build-export.mjs` replaces the owner's first name with `owner` everywhere in
the data (case-sensitive whole word; `Blake's` → `owner's`; the all-caps
`BLAKE WATCH` notes → `OWNER WATCH`) **except** where it is a player's name —
`Blake <Capitalized Surname>` is kept (Corum, Whiteheart, Cashman, Barnett,
Frazier, Ivy in this dump). It also walks every key recursively and aborts
without writing if any key is `stake`, `stakes`, `ticket`, `ticket_id`,
`paid`, `wager`, `wagered`, `units_risked` or `bet_amount`. The 2026-12-08
build: 509 redactions, 0 forbidden keys.

## Private data

The owner's own plays and CLV never enter the repo. They ride
`ledger/private/*.jsonl.gz` (same line shape) and the tarball, and are imported
from there by the same script. The root `.gitignore` excludes `ledger/private/`.

## Import

1. Paste `edge-tracker-agents/scripts/migrate-ledger.sql` into the Supabase SQL
   editor (idempotent; creates `ledger_docs` with RLS on and no anon policy).
2. Extract `ledger-private.tar.gz` at the repo root → `ledger/private/*.jsonl.gz`.
3. `cd edge-tracker-agents && node scripts/import-ledger.js` — dry run: counts and
   validates every line, needs no credentials. Expect 3,004 docs without the
   private data, 3,206 with it.
4. `node --env-file=.env scripts/import-ledger.js --write` — upserts in chunks
   of 200 on `(collection, doc_id)`; exits non-zero on any failed chunk; never
   logs row contents.
