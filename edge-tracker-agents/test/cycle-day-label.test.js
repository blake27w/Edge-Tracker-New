// ══════════════════════════════════════════════════════════════
// cycleDayLabel: which day the Budget payload is on, cycle-first (D113).
//
// The helper and its two call sites (the Signal strip and the cost-widget
// footer) are lifted out of index.html and run in a vm, as sig-steam-panel
// does. The Budget payload has carried `cycleStart/cycleEnd/cycleDay/cycleDays`
// only since #154 — an etBagCache replay of an older payload has none of them,
// and a backend that has not yet observed a reset sends them all null. Every
// access is defaulted inside the helper so the rendered copy never reads
// "day null/null", "cycle from undefined" or "NaN".
// ══════════════════════════════════════════════════════════════
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
let ctx;

before(async () => {
  const html = await readFile(join(root, 'index.html'), 'utf8');
  const lines = html.split('\n');
  const esc = lines.find((l) => /^function esc\(s\)/.test(l));
  const helper = html.match(/function cycleDayLabel\(b\)\{b=b\|\|\{\};[\s\S]*?return null;\}/)?.[0];
  assert.ok(esc && helper, 'index.html lost esc() or cycleDayLabel()');
  // The footer line reads `b.month` directly; it can do so only because
  // renderCostWidget returns before it for a missing payload. Pin that guard:
  // the strip is the only site a null payload can reach (as `{}`).
  assert.match(html, /function renderCostWidget\(b\)\{[\s\S]{0,400}?if\(!b\|\|b\.budget==null\)\{[\s\S]{0,400}?return h;/,
    'renderCostWidget no longer guards a missing payload before the footer line reads b.month');
  // Each call site is the `var l=cycleDayLabel(…)` line plus the one line
  // that renders from `l`. Wrapped as functions of the payload so the test
  // sees exactly the string the page would append.
  const site = (call) => {
    const i = lines.findIndex((l) => l.trim() === call);
    assert.ok(i > 0, `index.html lost the call site ${call}`);
    assert.ok(/cycleDayLabel|l&&l\.cycle|l\?/.test(lines[i + 1]), `the line after ${call} no longer renders from l`);
    return `${lines[i]}\n${lines[i + 1]}`;
  };
  const strip = `function renderStrip(bd){var h='';\n${site('var l=cycleDayLabel(bd);')}\nreturn h;}`;
  const footer = `function renderFooter(b){var h='';\n${site('var l=cycleDayLabel(b);')}\nreturn h;}`;
  ctx = vm.createContext({ String, Number, Object, Date, Math, isNaN });
  vm.runInContext([esc, helper, strip, footer].join('\n'), ctx, { filename: 'index.html(cycleDayLabel)' });
});

const FULL = {
  dayOfMonth: 8, daysInMonth: 31, month: '2026-12',
  cycleStart: '2026-12-02T00:00:00.000Z', cycleEnd: '2027-01-02T00:00:00.000Z', cycleDay: 7, cycleDays: 31, cycleSource: 'observed',
};
const CALENDAR = { day: 8, days: 31, cycle: false };
// Spread into this realm: a vm object has the context's Object.prototype.
const label = (b) => { const l = ctx.cycleDayLabel(b); return l == null ? l : { ...l }; };
const BAD = /null|NaN|undefined/;
const render = (b) => {
  // The strip always has an object (`state.agentsBudget||{}`); the footer is
  // reached only with a payload (guard pinned above).
  const out = { strip: ctx.renderStrip(b || {}), footer: b == null ? '' : ctx.renderFooter(b) };
  assert.ok(!BAD.test(out.strip), `strip leaked a missing value: ${out.strip}`);
  assert.ok(!BAD.test(out.footer), `footer leaked a missing value: ${out.footer}`);
  return out;
};

test('a full cycle payload reads as cycle day X/Y with the cycle bounds in the footer', () => {
  assert.deepEqual(label(FULL), { day: 7, days: 31, cycle: true, start: '2026-12-02', end: '2027-01-02' });
  const { strip, footer } = render(FULL);
  assert.ok(strip.includes('cycle day <b>7</b>/31'), strip);
  assert.ok(footer.includes('cycle from 2026-12-02 · resets 2027-01-02'), footer);
  assert.ok(!footer.includes('resets monthly'), 'the Budget panel speaks in cycle days; the footer must not say monthly beside it');
});

test('cycleStart null (the backend has not observed a reset yet) falls back to the calendar day', () => {
  const b = { ...FULL, cycleStart: null, cycleEnd: null, cycleDay: null, cycleDays: null, cycleSource: null };
  assert.deepEqual(label(b), CALENDAR);
  const { strip, footer } = render(b);
  assert.ok(strip.includes('day <b>8</b>/31') && !strip.includes('cycle day'), strip);
  assert.ok(footer.includes('resets monthly · 2026-12'), footer);
});

test('an old cached payload with no cycle fields at all renders exactly as it did before D113', () => {
  const b = { dayOfMonth: 8, daysInMonth: 31, month: '2026-12' };
  assert.deepEqual(label(b), CALENDAR);
  const { strip, footer } = render(b);
  assert.ok(strip.includes('day <b>8</b>/31'), strip);
  assert.ok(footer.includes('resets monthly · 2026-12'), footer);
});

test('cycleDay 0 is a value, not a missing number', () => {
  const b = { ...FULL, cycleDay: 0 };
  assert.deepEqual(label(b), { day: 0, days: 31, cycle: true, start: '2026-12-02', end: '2027-01-02' });
  assert.ok(render(b).strip.includes('cycle day <b>0</b>/31'));
});

test('cycleDays null with a cycleStart is an incomplete cycle: calendar fallback, never "/null"', () => {
  const b = { ...FULL, cycleDays: null };
  assert.deepEqual(label(b), CALENDAR);
  const { strip, footer } = render(b);
  assert.ok(strip.includes('day <b>8</b>/31') && !strip.includes('cycle day'), strip);
  assert.ok(footer.includes('resets monthly · 2026-12'), footer);
});

test('cycleEnd null keeps the start and drops the resets clause; a Date-shaped start is sliced to the day', () => {
  const b = { ...FULL, cycleEnd: null };
  assert.deepEqual(label(b), { day: 7, days: 31, cycle: true, start: '2026-12-02', end: null });
  const { footer } = render(b);
  assert.ok(footer.includes('cycle from 2026-12-02') && !footer.includes('resets'), footer);
});

test('nothing usable — empty, null or undefined payload, or a month-less fallback — renders no day and no leaked token', () => {
  for (const b of [undefined, null, {}, { cycleStart: '2026-12-02' }, { dayOfMonth: 8 }]) {
    assert.equal(label(b), null, JSON.stringify(b));
    const { strip, footer } = render(b);
    assert.ok(!/day /.test(strip), `no day claim for ${JSON.stringify(b)}: ${strip}`);
    if (b != null) assert.ok(footer.includes('resets monthly · ') && footer.endsWith('</div>'), footer);
  }
});
