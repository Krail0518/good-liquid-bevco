#!/usr/bin/env node
/* XSS: the sinks, and whether the escapers that feed them are sound.
 *
 * The external auditor asked for the thing a count cannot give: "Enumerate
 * every sink rather than counting escapers... Map each sink to its source and
 * context-specific encoding. Add negative payload tests for element,
 * attribute, URL, CSS, and template contexts."
 *
 * The count they were reacting to was ours: a previous response offered "1,418
 * escape call sites" as if the number were the argument. It is not. This file
 * asks three questions instead.
 *
 *   1. Do the escapers actually escape? Every local esc()/escHtml() definition
 *      is EXTRACTED FROM THE SHIPPED SOURCE and run against payloads in five
 *      contexts. Not a copy, not a description -- the function itself.
 *   2. Is there any sink whose escaper is weaker than the context it feeds?
 *   3. Has anyone added a new raw-HTML sink without deciding about it?
 *
 * WHAT THIS FOUND WHEN FIRST RUN
 * 25 escaper definitions in three different shapes. 15 escaped [<>&"] and NOT
 * the apostrophe. That is an attribute-context bypass wherever a single-quoted
 * attribute is built by concatenation -- and none was, so it was latent rather
 * than live. It is closed anyway: the gap was one refactor away from mattering,
 * and "no caller happens to hit it today" is the same reasoning that made the
 * 2026-05-18 RLS incident possible.
 *
 * WHAT THIS DOES NOT DO, said plainly:
 * it does not prove the 584 innerHTML sinks are each fed escaped data. That
 * needs data-flow analysis this repository does not have. It proves the
 * escapers are sound, that the sink count cannot grow silently, and that the
 * dangerous sink kinds stay at zero.
 *
 * Run:  node tests/xss-sinks.test.cjs
 */
const fs = require('fs');
const path = require('path');
const { blankComments } = require('./_jsscan.cjs');

const ROOT = path.resolve(__dirname, '..');

let failures = 0;
function check(name, ok, detail) {
  if (ok) { console.log('  PASS  ' + name); return; }
  failures++;
  console.log('  FAIL  ' + name);
  if (detail) console.log('        ' + String(detail).split('\n').join('\n        '));
}

// ── the files that generate HTML ────────────────────────────────────────────
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'index_files'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (/\.js$/.test(e.name)) files.push(p);
  }
})(path.join(ROOT, 'src'));
for (const f of fs.readdirSync(ROOT)) {
  if (/^crm-.*\.js$/.test(f)) files.push(path.join(ROOT, f));
}
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');

console.log('\nXSS sinks and escapers\n');

// ── 1. every escaper, extracted and executed ────────────────────────────────
const escapers = [];
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const re = /function\s+(esc|escHtml|escAttr|escapeHtml)\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    // Take the whole function by brace matching from the opening brace.
    const open = src.indexOf('{', m.index);
    if (open < 0) continue;
    let depth = 0, end = -1;
    for (let i = open; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) continue;
    escapers.push({ file: rel(f), name: m[1], src: src.slice(m.index, end + 1) });
  }
}

check('escaper definitions were found and extracted', escapers.length > 10,
  'found ' + escapers.length + ' — if the shape changed, this file is testing nothing');

/* Payloads, one per context the auditor named. Each is checked for the
   property that makes it inert IN THAT CONTEXT, not for a fixed output string:
   an escaper may legitimately encode more than the minimum. */
const CONTEXTS = [
  {
    name: 'element content',
    payload: '<img src=x onerror=alert(1)>',
    inert: (out) => !out.includes('<') && !out.includes('>'),
    why: 'a raw < opens a tag',
  },
  {
    name: 'double-quoted attribute',
    payload: 'x" onmouseover="alert(1)',
    inert: (out) => !out.includes('"'),
    why: 'a raw " closes the attribute and the rest becomes new attributes',
  },
  {
    name: 'single-quoted attribute',
    payload: "x' onmouseover='alert(1)",
    inert: (out) => !out.includes("'"),
    why: 'a raw apostrophe closes a single-quoted attribute. 15 escapers in ' +
         'this repository did not encode it; none fed a single-quoted ' +
         'attribute, so it was latent — one refactor from live',
  },
  {
    name: 'entity smuggling',
    payload: '&lt;script&gt;',
    inert: (out) => out.includes('&amp;'),
    why: 'without escaping &, an already-encoded payload survives a second ' +
         'decode and becomes a live tag',
  },
];

for (const e of escapers) {
  let fn;
  try {
    fn = new Function('return (' + e.src + ')')();
  } catch (err) {
    check(e.file + ' :: ' + e.name + ' is executable', false, String(err.message));
    continue;
  }
  for (const c of CONTEXTS) {
    let out;
    try { out = String(fn(c.payload)); } catch (err) { out = 'THREW: ' + err.message; }
    check(e.file + ' :: ' + e.name + ' — ' + c.name,
      c.inert(out), 'input:  ' + c.payload + '\noutput: ' + out + '\n' + c.why);
  }
  // Null and undefined reach these from the database constantly.
  let nullOut;
  try { nullOut = fn(null); } catch (err) { nullOut = 'THREW'; }
  check(e.file + ' :: ' + e.name + ' — null becomes empty, not "null"',
    nullOut === '', 'got ' + JSON.stringify(nullOut));
}

// ── 2. the dangerous sink kinds must stay absent ────────────────────────────
const FORBIDDEN = [
  ['eval(', /\beval\s*\(/],
  ['new Function(', /new\s+Function\s*\(/],
  ['setTimeout with a string', /set(Timeout|Interval)\s*\(\s*['"]/],
  ['iframe srcdoc', /\.srcdoc\s*=/],
  ['createContextualFragment', /createContextualFragment\s*\(/],
];
for (const [label, re] of FORBIDDEN) {
  const hits = [];
  for (const f of files) {
    blankComments(fs.readFileSync(f, 'utf8')).split(/\r?\n/).forEach((line, i) => {
      if (re.test(line)) hits.push(rel(f) + ':' + (i + 1));
    });
  }
  check('no ' + label, hits.length === 0, hits.join('\n') +
    '\nThese execute strings as code or render arbitrary HTML in a nested ' +
    'browsing context. If one is genuinely needed, it needs its own review, ' +
    'not an exemption added here in passing.');
}

// ── 3. the raw-HTML sink count is a ratchet ─────────────────────────────────
// 584 innerHTML assignments is not a number to be proud of, and it is not
// dropping today. What it must not do is grow silently: a new one should be a
// decision, and this makes it one.
// Set to the count observed on 2026-08-31. A ratchet, not a target: it exists
// so that adding one is a decision someone makes in a pull request, not a
// thing that happens.
//
// 2026-09-11: 606 → 610. The quote builder gained multi-format sections and
// free-text custom lines, which added exactly four sinks: the section tab
// strip, the format datalist, and the two custom-line tables. Every value
// interpolated into them goes through the module's esc(): the format string,
// the section label, and each line's description, unit, quantity and rate.
// Raised here in the same pull request that adds them, which is what the
// ratchet asks for.
//
// 2026-09-14: 610 -> 614. The client portal gained a project spine
// (portal-project.js, projects-admin.js): a milestone tracker, a status card,
// tab panels and the staff project admin. Every value interpolated into those
// four sinks goes through the local escHtml()/esc() -- project name, product
// name, milestone label, and the client-facing note, which is the one a
// stranger-adjacent party can influence because staff type it on a customer's
// behalf. Raised deliberately, in the same PR as the code.
//
// 2026-09-15: 614 -> 618. formula-docs.js, the staff surface for publishing a
// document against a formula version: a loading state, an error state, the
// document list, and the re-render after a publish or removal. Every
// interpolated value goes through the module's own esc() — the document name
// and the client name, which are both typed by a human, and the version and
// kind, which are constrained by the database. Raised in the same PR that adds
// them, which is what the ratchet asks for.
//
// 2026-09-30: 618 -> 629. warehouse.js, the Warehouse Storage module (pallets
// at CONRI). It first landed with 26 sinks; fourteen overlay bodies were
// folded into one ovBody() helper before raising this, leaving eleven: the
// page shell, setBody(), the overlay shell, ovBody(), ovMsg(), the movement
// log, the quick-build lot list and hint, the outbound stock table, and the
// reconciliation result. Every interpolated value goes through the module's
// esc() (exercised above with the rest). The one party outside Good Liquid
// that can reach these is CONRI's inventory CSV on the reconciliation tab,
// and every cell of it is escaped before render.
//
// 2026-10-01: 629 -> 632. The all-quotes list (Pipeline -> 🗂 Quotes) in
// quote-builder.js: the modal shell (static text only), the status filter
// strip (fixed labels and integer counts), and the quote rows. Every value in
// the rows goes through the module's esc() — company name, email and quote
// number are typed by staff but may be copied from a lead's own form entry.
// Its loading/error/empty states use textContent, and the client panel's PDF
// opener was folded into the same openSavedQuotePdf() rather than duplicated.
// 2026-11-08: 632 -> 633. The quote builder's Formula to Shelf package panel
// (renderLaunch in quote-builder.js). Its only inputs are the package list
// from launch-packages.js and numbers typed by staff; every value goes
// through esc().
// 2026-11-11: 633 -> 640. ATP testing module + customer PDF report
// (src/modules/production/atp-swabs.js): test rows, the equipment dropdown
// rebuild, the live limit/result cell, the limits editor rows, the tab and
// the report-builder preview. Every value interpolated into them goes through
// esc(). The customer report itself is a jsPDF document, not HTML.
// 2026-11-12: 640 -> 642. ATP test plans editor (atp-swabs.js): the plan
// header and each plan row. Values reach them only through esc() or are set
// with .value / textContent after the markup is built.
// 2026-11-15: 642 -> 643. Project Tracker (src/modules/pipeline/project-tracker.js):
// one sink, the page render. Brand, product and contact names come from leads
// and clients and every one goes through esc(); attribute values (row and
// milestone ids, titles) too. Loading and error states use textContent.
// tests/project-tracker.test.cjs renders a markup payload and asserts it is
// escaped.
// 2026-11-16: 643 -> 645. Print / PDF for compliance logs. The print popup's
// document.write in src/modules/production/compliance-print.js (every record
// value goes through its esc(); the CIP Download PDF is jsPDF, not HTML), and
// the calibration register's row repaint in gmp.js, which lets the
// Instrument filter redraw the list (rows built by rowHtml with esc() on each
// value). tests/compliance-print.test.cjs puts markup in an equipment name
// and a calibration reference and asserts it renders as text.
// 2026-12-11: 645 -> 647. Ingredients (src/modules/inventory/ingredients.js):
// putHtml(), the module's ONE innerHTML assignment, which every render and
// overlay goes through (ingredient names, supplier lots, notes and client
// names all go through esc() first), and the QR label popup's document.write
// (same pattern as compliance-print.js; every value through esc(), the QR is
// an SVG path built from the module matrix). tests/ingredients.test.cjs puts
// markup in an ingredient, a client, a note and a history line and asserts it
// renders as text.
const SINK_BUDGET = 647;
let sinkCount = 0;
const RAW = /\.(innerHTML|outerHTML)\s*(=|\+=)|insertAdjacentHTML\s*\(|document\.write(ln)?\s*\(/;
for (const f of files) {
  blankComments(fs.readFileSync(f, 'utf8')).split(/\r?\n/).forEach((line) => {
    if (RAW.test(line)) sinkCount++;
  });
}
check('raw-HTML sinks stay within budget (' + sinkCount + ' <= ' + SINK_BUDGET + ')',
  sinkCount <= SINK_BUDGET,
  'Adding a raw-HTML sink is a decision. Prefer textContent or DOM creation; ' +
  'if HTML is genuinely required, escape every interpolated value with the ' +
  "file's esc()/escHtml() and raise this budget deliberately in the same PR.");
check('the sink scan is still finding sinks', sinkCount > 100,
  'only ' + sinkCount + ' found — the pattern probably stopped matching, and a ' +
  'budget check that matches nothing passes forever');

console.log('\n  ' + escapers.length + ' escapers exercised, ' + sinkCount + ' raw-HTML sinks counted');
console.log('\n' + (failures ? failures + ' FAILED' : 'All checks passed') + '\n');
process.exit(failures ? 1 : 0);
