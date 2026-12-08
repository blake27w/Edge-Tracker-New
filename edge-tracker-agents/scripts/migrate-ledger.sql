-- ════════════════════════════════════════════════════════════════
-- Edge Tracker — Ledger document store (D116)
-- Run in the Supabase SQL editor. Hand-run; scripts/migrate.js does not
-- know this table. Safe to re-run: every statement is IF NOT EXISTS /
-- idempotent.
--
-- The "Edge Tracker Ledger" claude.ai artifact kept its market records
-- (board, proj, splits, discrepancies, meta) and the owner's plays/clv in a
-- per-collection document database. D116 moves them here: one jsonb table
-- keyed (collection, doc_id) rather than one table per collection, because
-- the document shapes are still moving and the import must be idempotent
-- (an upsert on the key; see scripts/import-ledger.js).
--
-- The public collections are imported from ledger/export/*.jsonl.gz, which is
-- committed (redacted — the repo is public). The PRIVATE collections (plays,
-- clv — stakes, books, tickets) are imported from ledger/private/*.jsonl.gz,
-- which is gitignored and travels as ledger-private.tar.gz; they are never
-- in the repo.
-- ════════════════════════════════════════════════════════════════

create table if not exists ledger_docs (
  collection  text not null,              -- board | proj | splits | discrepancies | meta | plays | clv
  doc_id      text not null,              -- the artifact's document id (e.g. nfl-1207-dal-sea)
  data        jsonb not null,             -- the document as exported (redacted for public collections)
  version     integer,                    -- artifact doc version when the export carried one; else null
  updated_at  timestamptz,                -- artifact updatedAt when the export carried one; else null
  imported_at timestamptz not null default now(),
  primary key (collection, doc_id)
);
create index if not exists ledger_docs_collection_idx on ledger_docs (collection);
create index if not exists ledger_docs_data_gin on ledger_docs using gin (data);

-- The agents (and import-ledger.js) connect with the service-role key, which
-- bypasses RLS entirely. Enabling RLS with NO anon policy is deliberate: the
-- anon key can read nothing from this table, and the private collections
-- (plays, clv) must never be reachable from a browser. Do not add an anon
-- policy here without splitting the private collections out first.
alter table ledger_docs enable row level security;
