// ══════════════════════════════════════════════════════════════
// Build ledger/export/*.jsonl.gz from an exported Ledger artifact
// database (one JSON file per doc, laid out <src>/<collection>/<id>.json).
//
//   node ledger/export/build-export.mjs <source-dir> [--out ledger/export]
//
// Each output line: {"collection","doc_id","data","version","updated_at"}.
// Lines are sorted by doc_id so a rebuild from the same source is
// byte-identical. The repo is public (D116), so two guards run on every doc:
//   1. the owner's first name is redacted to "owner" (case-sensitive word
//      match; "Blake's" → "owner's"), EXCEPT when it is a player's name —
//      "Blake <Capitalized Surname>" is kept verbatim (Corum, Whiteheart, …).
//      The all-caps "BLAKE" (the owner's "BLAKE WATCH" board notes) is
//      redacted to "OWNER" for the same reason.
//   2. no key anywhere in the data may be a stake/ticket field. If one is
//      found the build aborts with exit 2 and writes nothing — the owner's
//      plays and CLV belong in ledger/private/, never here.
// ══════════════════════════════════════════════════════════════
import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { gzipSync } from 'node:zlib';

const FORBIDDEN_KEYS = new Set([
  'stake', 'stakes', 'ticket', 'ticket_id', 'paid', 'wager', 'wagered', 'units_risked', 'bet_amount',
]);

// "Blake" as a whole word, not followed by " Capitalized" (a player surname).
const OWNER_RE = /\bBlake\b(?! [A-Z][a-z]+)/g;
const OWNER_CAPS_RE = /\bBLAKE\b/g;

function redactString(s) {
  return s.replace(OWNER_RE, 'owner').replace(OWNER_CAPS_RE, 'OWNER');
}

// Walk the value: redact strings (values AND keys), assert no forbidden key.
function redact(value, path, found) {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((v, i) => redact(v, `${path}[${i}]`, found));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k.toLowerCase())) found.push(`${path}.${k}`);
      out[redactString(k)] = redact(v, `${path}.${k}`, found);
    }
    return out;
  }
  return value;
}

// Accept either the bare doc ({id, ...fields}) or a wrapped export
// ({id, data:{...}, version, updatedAt}); the Ledger dump is the former.
function unwrap(json, fileId) {
  const wrapped = json && typeof json.data === 'object' && json.data !== null
    && Object.keys(json).every((k) => ['id', 'data', 'version', 'updatedAt', 'updated_at'].includes(k));
  if (wrapped) {
    return {
      doc_id: String(json.id ?? fileId),
      data: json.data,
      version: Number.isInteger(json.version) ? json.version : null,
      updated_at: json.updatedAt ?? json.updated_at ?? null,
    };
  }
  return { doc_id: String(json.id ?? fileId), data: json, version: null, updated_at: null };
}

function main() {
  const args = process.argv.slice(2);
  const src = args.find((a) => !a.startsWith('--'));
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 ? args[outIdx + 1] : 'ledger/export';
  if (!src) {
    console.error('usage: node ledger/export/build-export.mjs <source-dir> [--out <dir>]');
    process.exit(1);
  }

  const collections = readdirSync(src).filter((c) => statSync(join(src, c)).isDirectory()).sort();
  const outputs = [];
  const forbidden = [];
  let redactions = 0;
  for (const collection of collections) {
    const files = readdirSync(join(src, collection)).filter((f) => f.endsWith('.json'));
    const rows = [];
    for (const f of files) {
      const raw = readFileSync(join(src, collection, f), 'utf8');
      const json = JSON.parse(raw);
      const doc = unwrap(json, basename(f, '.json'));
      const before = JSON.stringify(doc.data);
      redactions += (before.match(OWNER_RE) || []).length + (before.match(OWNER_CAPS_RE) || []).length;
      const data = redact(doc.data, `${collection}/${doc.doc_id}`, forbidden);
      rows.push({ collection, doc_id: doc.doc_id, data, version: doc.version, updated_at: doc.updated_at });
    }
    rows.sort((a, b) => (a.doc_id < b.doc_id ? -1 : a.doc_id > b.doc_id ? 1 : 0));
    outputs.push({ collection, rows });
  }

  if (forbidden.length) {
    console.error(`ABORT: ${forbidden.length} stake/ticket field(s) found in the export source — nothing written.`);
    for (const p of forbidden.slice(0, 50)) console.error(`  ${p}`);
    process.exit(2);
  }

  mkdirSync(outDir, { recursive: true });
  let total = 0;
  for (const { collection, rows } of outputs) {
    const body = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
    // Fixed mtime so the gzip header is deterministic too.
    const gz = gzipSync(Buffer.from(body, 'utf8'), { level: 9 });
    gz[4] = gz[5] = gz[6] = gz[7] = 0; // MTIME
    gz[9] = 3;                          // OS = Unix
    writeFileSync(join(outDir, `${collection}.jsonl.gz`), gz);
    console.log(`${collection.padEnd(14)} ${String(rows.length).padStart(5)} docs`);
    total += rows.length;
  }
  console.log(`${'total'.padEnd(14)} ${String(total).padStart(5)} docs · ${redactions} owner-name redactions · 0 stake/ticket keys`);
}

main();
