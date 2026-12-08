// ══════════════════════════════════════════════════════════════
// Import the Ledger export into Supabase `ledger_docs` (D116).
//   node scripts/import-ledger.js            dry run: count + validate, write nothing
//   node scripts/import-ledger.js --write    upsert on (collection, doc_id)
//
// Reads every *.jsonl.gz under <repo>/ledger/export/ (public, committed,
// redacted) and — if the directory exists — <repo>/ledger/private/ (the
// owner's plays/clv; gitignored, extracted from ledger-private.tar.gz at the
// repo root). Same line shape in both:
//   {"collection","doc_id","data":{…},"version":<n|null>,"updated_at":<iso|null>}
//
// Expected totals: 3,004 docs from ledger/export/ alone; 3,206 with the
// private collections present. The table must exist first — paste
// scripts/migrate-ledger.sql in the Supabase SQL editor.
//
// Env: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY, read from process.env like
// every other script (e.g. `node --env-file=.env scripts/import-ledger.js`).
// A dry run needs neither. Row contents are NEVER logged — private rows carry
// stakes and tickets; only collection names, doc_ids-free counts and error
// messages are printed.
// ══════════════════════════════════════════════════════════════
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, basename } from 'node:path';
import { gunzipSync } from 'node:zlib';
import db from '../src/db/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, '..', '..');
const SOURCES = [
  { label: 'public ', dir: join(REPO, 'ledger', 'export') },
  { label: 'private', dir: join(REPO, 'ledger', 'private') },
];
const TABLE = 'ledger_docs';
const CHUNK = 200;

function usage() {
  console.log('Usage: node scripts/import-ledger.js [--write]');
  console.log('  default   dry run — counts and validates every line, writes nothing, needs no Supabase env');
  console.log('  --write   upsert into ledger_docs on (collection, doc_id), 200 rows per chunk');
  console.log('Expected: 3,004 docs from ledger/export/ alone; 3,206 with ledger/private/ extracted.');
}

// Validate one parsed line. Returns a reason string, or null when valid.
function invalidReason(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return 'line is not an object';
  if (typeof row.collection !== 'string' || !row.collection) return 'collection missing';
  if (typeof row.doc_id !== 'string' || !row.doc_id) return 'doc_id missing';
  if (!row.data || typeof row.data !== 'object' || Array.isArray(row.data)) return 'data is not an object';
  if (row.version != null && !Number.isInteger(row.version)) return 'version is not an integer';
  if (row.updated_at != null && typeof row.updated_at !== 'string') return 'updated_at is not a string';
  return null;
}

// Load every .jsonl.gz in a directory → { files, rows: {collection → [rows]}, invalid }
function load(dir) {
  const out = { files: 0, byCollection: new Map(), invalid: [] };
  if (!existsSync(dir)) return out;
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl.gz')).sort();
  for (const f of files) {
    out.files++;
    const text = gunzipSync(readFileSync(join(dir, f))).toString('utf8');
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      let row;
      try { row = JSON.parse(line); } catch (e) { out.invalid.push(`${basename(f)}:${i + 1} — unparseable JSON`); return; }
      const why = invalidReason(row);
      if (why) { out.invalid.push(`${basename(f)}:${i + 1} — ${why}`); return; }
      if (!out.byCollection.has(row.collection)) out.byCollection.set(row.collection, []);
      out.byCollection.get(row.collection).push({
        collection: row.collection,
        doc_id: row.doc_id,
        data: row.data,
        version: row.version ?? null,
        updated_at: row.updated_at ?? null,
      });
    });
  }
  return out;
}

function printTable(title, rows) {
  console.log(`\n${title}`);
  console.log(`  ${'collection'.padEnd(16)}${'docs'.padStart(7)}${rows[0]?.length > 2 ? '  written  failed' : ''}`);
  for (const r of rows) {
    console.log(`  ${r[0].padEnd(16)}${String(r[1]).padStart(7)}${r.length > 2 ? `${String(r[2]).padStart(9)}${String(r[3]).padStart(8)}` : ''}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) { usage(); process.exit(0); }
  const write = args.includes('--write');

  const plan = new Map(); // collection → { source, rows }
  let invalid = [];
  for (const { label, dir } of SOURCES) {
    const loaded = load(dir);
    const present = existsSync(dir);
    console.log(`${label} ${dir} — ${present ? `${loaded.files} file(s)` : 'absent (skipped)'}`);
    invalid = invalid.concat(loaded.invalid);
    for (const [collection, rows] of loaded.byCollection) {
      if (plan.has(collection)) {
        // Same collection in both dirs would make the later file win silently; refuse.
        invalid.push(`${collection}: appears in more than one source directory`);
        continue;
      }
      plan.set(collection, { source: label.trim(), rows });
    }
  }

  const summary = [...plan.entries()].map(([c, { rows }]) => [c, rows.length]);
  const total = summary.reduce((n, r) => n + r[1], 0);
  printTable('Docs per collection', summary);
  console.log(`  ${'total'.padEnd(16)}${String(total).padStart(7)}`);

  if (invalid.length) {
    console.error(`\n✗ ${invalid.length} invalid line(s):`);
    for (const m of invalid.slice(0, 30)) console.error(`  ${m}`);
    if (invalid.length > 30) console.error(`  … ${invalid.length - 30} more`);
    process.exit(1);
  }
  if (!total) { console.error('\n✗ nothing to import — no *.jsonl.gz found'); process.exit(1); }

  if (!write) {
    console.log('\ndry run — pass --write to upsert');
    return;
  }

  if (!db.isConnected()) {
    console.error('\n✗ Supabase not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (e.g. node --env-file=.env …)');
    process.exit(1);
  }

  const results = [];
  let anyFailed = false;
  for (const [collection, { rows }] of plan) {
    let written = 0;
    let failed = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      try {
        const res = await db.upsert(TABLE, chunk, 'collection,doc_id');
        if (res.skipped) {
          // DRY_RUN=true in the env makes db.upsert a no-op; that is not a write.
          failed += chunk.length;
          console.error(`  ✗ ${collection} chunk ${i / CHUNK + 1}: upsert skipped (DRY_RUN set?)`);
        } else {
          written += res.count ?? chunk.length;
        }
      } catch (e) {
        // Error message only — never the rows.
        failed += chunk.length;
        console.error(`  ✗ ${collection} chunk ${i / CHUNK + 1} (${chunk.length} rows): ${e.message}`);
      }
    }
    if (failed) anyFailed = true;
    results.push([collection, rows.length, written, failed]);
  }
  printTable('Upsert results', results);

  if (anyFailed) {
    console.error('\n✗ some chunks failed — re-run after fixing; the upsert is idempotent');
    process.exit(1);
  }
  console.log(`\n✓ ${total} docs upserted into ${TABLE}`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
