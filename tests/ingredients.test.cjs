/*
 * ingredients.test.cjs — Ingredients page (src/modules/inventory/ingredients.js)
 *
 * WHAT THIS PROVES
 * ----------------
 * The page, driven the way the floor drives it, against an in-memory stand-in
 * for Supabase:
 *
 *   - wiring: sidebar link hidden until admin/sales login, mount point, script
 *     tag, both sales page lists, and the warehouse/viewer roles left out
 *   - the job dashboard status rules (lineStatus): Needed, Ordered, Partially
 *     received, Received - hold, Available, Depleted, with kg <-> lb
 *   - a scan of the label link, the bare code or a typed number all resolve to
 *     the same container ID; anything else does not
 *   - the record a scan opens carries every field of the SOP's record table
 *   - script in an ingredient name or a note stays text (CLAUDE.md rule 5)
 *   - ➖ Use writes ONE ing_events row naming the job reservation, and the page
 *     never writes a container's quantity, status or location directly
 *   - + Receive delivery with 3 identical containers inserts 3 rows (never a
 *     status, code or remaining quantity: the server owns those), attaches the
 *     photo to all 3, reserves for the chosen job line, and prints 3 labels
 *   - each label carries the readable fields, and its QR DECODES (jsQR) to the
 *     live-record link for that container
 *   - the QR library is loaded with the pinned SRI hash, and that hash matches
 *     the npm file jsDelivr serves (a wrong hash would block the script)
 *   - /?ing=GL-000142 opens that record once staff are signed in
 *   - review fix A (right ingredient): a container is offered only job lines
 *     for the same ingredient (case and spacing aside), and receiving refuses
 *     to reserve a delivery against a line for another ingredient
 *   - review fix B (release checks): each check is Passed / Failed / Not
 *     checked (true / false / null, never a default false); a container with a
 *     check not passed, or a required COA missing, says why and offers no
 *     Release; Record checks writes the three states as chosen
 *
 * WHAT IT DOES NOT PROVE
 * ----------------------
 * That the database enforces the rules. Those are triggers and column grants,
 * proven by scripts/ingredient-tracking-proof.sql: live, rolled back, as
 * staff, warehouse role, portal customer, self-registered stranger and anon.
 *
 * Needs qrcode-generator@1.4.4 and jsqr@1.4.0 on NODE_PATH (installed next to
 * Playwright in the smoke workflow), so it runs without the CDN.
 *
 * Run:  NODE_PATH=… node tests/ingredients.test.cjs
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright');

const ROOT = process.env.REPO_ROOT || path.resolve(__dirname, '..');
const PORT = 8961;
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  PASS  ' + name);
  else { console.log('  FAIL  ' + name + (detail ? '\n          ' + detail : '')); failures++; }
}
function resolveOrNull(id) { try { return require.resolve(id); } catch (e) { return null; } }
const QR_LIB = resolveOrNull('qrcode-generator/qrcode.js');
const JSQR = resolveOrNull('jsqr/dist/jsQR.js');

const XSS = '<img src=x onerror="window.__xss=1">';
const PATIZAN = { id: 'c-pat', name: 'Patizan' };
const EVIL = { id: 'c-evil', name: 'Evil ' + XSS };
const JOB = { id: 'p-mpf', client_id: PATIZAN.id, name: 'Mango Passionfruit V2', product_name: null, status: 'active' };
const JOB_EVIL = { id: 'p-evil', client_id: EVIL.id, name: 'Job ' + XSS, product_name: null, status: 'active' };
const LOC_B2 = { id: 'l-b2', name: 'R&D rack B — shelf 2', kind: 'rack', active: true };
const LOC_C1 = { id: 'l-c1', name: 'Cooler 1', kind: 'cooler', active: true };
const STAFF = { id: 'u-1', name: 'Dana Floor', email: 'dana@example.test' };

const REQ = { id: 'r-mango', project_id: JOB.id, client_id: PATIZAN.id, ingredient: 'Allen Mango AF19035', required_qty: 4, unit: 'kg',
  order_status: 'ordered', supplier: 'Allen Flavors', po_number: 'PO-77', expected_date: '2026-12-20', notes: null };
const REQ_CITRIC = { id: 'r-citric', project_id: JOB.id, client_id: PATIZAN.id, ingredient: 'Citric acid', required_qty: 10, unit: 'lb',
  order_status: 'needed', supplier: null, po_number: null, expected_date: null, notes: null };

const C142 = { id: 'k-142', container_code: 'GL-000142', ingredient: 'Allen Mango AF19035', supplier: 'Allen Flavors', supplier_item_code: 'AF19035',
  supplier_lot: 'L2611-04', expiry_date: '2027-06-30', retest_date: null, client_id: PATIZAN.id, project_id: JOB.id, contents: '2 × 1 kg bottles',
  unit: 'kg', qty_received: 2, qty_remaining: 1.6, status: 'hold', location_id: LOC_B2.id, opened_at: null, identity_ok: true,
  packing_slip_ok: true, condition_ok: true, inspection_notes: null, notes: 'Keep cold ' + XSS, received_by: STAFF.id,
  received_at: '2026-12-10T15:04:00Z', released_by: null, released_at: null };
const C143 = Object.assign({}, C142, { id: 'k-143', container_code: 'GL-000143', status: 'available', qty_remaining: 2, notes: null });
const C_EVIL = Object.assign({}, C142, { id: 'k-evil', container_code: 'GL-000150', ingredient: 'Evil ' + XSS, client_id: EVIL.id, project_id: JOB_EVIL.id, notes: null });
// Shared citric acid on hold: identity not checked, condition FAILED, COA
// required and not attached. It must not be releasable.
const C144 = Object.assign({}, C142, { id: 'k-144', container_code: 'GL-000144', ingredient: 'citric  ACID', client_id: null, project_id: null,
  unit: 'lb', qty_received: 50, qty_remaining: 50, identity_ok: null, packing_slip_ok: true, condition_ok: false, coa_required: true, notes: null });
const A143 = { id: 'a-143', container_id: C143.id, requirement_id: REQ.id, qty_allocated: 2, qty_used: 0.4, req: REQ };

const FIX = {
  clients: [PATIZAN, EVIL],
  projects: [JOB, JOB_EVIL],
  ing_locations: [LOC_B2, LOC_C1],
  ing_containers: [C142, C143, C_EVIL, C144],
  ing_allocations: [A143],
  ing_requirements: [
    Object.assign({}, REQ, { allocs: [Object.assign({}, A143, { container: { status: 'available', unit: 'kg' } })] }),
    Object.assign({}, REQ_CITRIC, { allocs: [] })
  ],
  ing_events: [
    { id: 'e-1', container_id: C142.id, kind: 'receive', qty: 2, note: null, qty_after: 2, status_after: 'hold', location_after: LOC_B2.id, allocation_id: null, created_by: STAFF.id, created_at: '2026-12-10T15:04:00Z' },
    { id: 'e-2', container_id: C142.id, kind: 'adjust', qty: 1.6, note: 'Spill ' + XSS, qty_after: 1.6, status_after: 'hold', location_after: LOC_B2.id, allocation_id: null, created_by: STAFF.id, created_at: '2026-12-10T16:00:00Z' }
  ],
  ing_documents: [{ id: 'd-1', container_id: C142.id, kind: 'label_photo', path: 'containers/k-142/1-label.jpg', filename: 'label.jpg', created_at: '2026-12-10T15:05:00Z' }],
  profiles: [STAFF]
};

const PAGE = `<!doctype html><meta charset="utf-8"><body>
<div id="cpg-ingredients" class="cpg act"></div>
<script>
window.GL_HOOKS = { _navHooks: [], registerNavHook: function(fn){ this._navHooks.push(fn); } };
window.__navs = [];
window.cNav = function(p){ window.__navs.push(p); };
window.can = function(p){ return p === 'ingredients'; };
var FIX = ${JSON.stringify(FIX)};
window.__writes = [];
var seq = 200;
function Q(table, op, payload){ this.t = table; this.op = op; this.payload = payload; this.f = []; }
['select','order','limit','or','ilike','range','not','neq'].forEach(function(m){ Q.prototype[m] = function(){ return this; }; });
Q.prototype.eq = function(k, v){ this.f.push([k, v]); return this; };
Q.prototype.is = function(k, v){ this.f.push([k, v]); return this; };
Q.prototype.in = function(k, vals){ this.f.push([k, vals, 'in']); return this; };
Q.prototype.then = function(res, rej){
  var self = this, rows;
  var match = function(r){ return self.f.every(function(f){
    if(f[2] === 'in') return f[1].indexOf(r[f[0]]) >= 0;
    return r[f[0]] === undefined ? f[1] === null : r[f[0]] === f[1]; }); };
  if(self.op === 'select'){
    rows = (FIX[self.t] || []).filter(match);
  } else {
    window.__writes.push({ table: self.t, op: self.op, payload: self.payload, filters: self.f });
    var list = Array.isArray(self.payload) ? self.payload : [self.payload || {}];
    rows = list.map(function(r){
      var row = Object.assign({ id: self.t + '-' + (++seq) }, r);
      if(self.t === 'ing_containers' && self.op === 'insert'){
        // What the server's trigger does: it owns these.
        row.container_code = 'GL-000' + seq; row.status = 'hold'; row.qty_remaining = r.qty_received;
        row.received_by = 'u-1'; row.received_at = '2026-12-11T14:00:00Z';
      }
      if(self.op === 'insert' && FIX[self.t]) FIX[self.t].push(row);
      return row;
    });
  }
  return Promise.resolve({ data: rows, error: null }).then(res, rej);
};
window.supa = { from: function(t){ return {
  select: function(){ return new Q(t, 'select'); },
  insert: function(p){ return new Q(t, 'insert', p); },
  update: function(p){ return new Q(t, 'update', p); },
  delete: function(){ return new Q(t, 'delete'); } }; },
  storage: { from: function(b){ return {
    upload: function(p){ window.__writes.push({ table: 'storage:' + b, op: 'upload', payload: p }); return Promise.resolve({ data: { path: p }, error: null }); },
    createSignedUrl: function(p){ return Promise.resolve({ data: { signedUrl: 'about:blank' }, error: null }); } }; } } };
<\/script>
<script src="/jsqr.js"><\/script>
<script src="/src/modules/inventory/ingredients.js"><\/script></body>`;

const server = http.createServer((req, res) => {
  const p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/' || p === '/index.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(PAGE); }
  if (p === '/jsqr.js' && JSQR) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(JSQR)); }
  if (p === '/gl-print-ing-label.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(fs.readFileSync(path.join(ROOT, p))); }
  if (p === '/src/modules/inventory/ingredients.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    return res.end(fs.readFileSync(path.join(ROOT, p)));
  }
  res.writeHead(404); res.end();
});

(async () => {
  console.log('Ingredients module\n');

  // ── Static wiring ─────────────────────────────────────────────────
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const nav = (html.match(/<div class="cni" id="nav-ingredients"[^>]*>/) || [])[0] || '';
  check('sidebar has an Ingredients link, hidden until login', !!nav && /display:none/.test(nav), nav);
  check('the link routes through cNav to the ingredients page', /data-gl-action="cNav"/.test(nav) && /data-gl-arg1="ingredients"/.test(nav));
  check('the page has a mount point', /<div id="cpg-ingredients" class="cpg"><\/div>/.test(html));
  check('the module is loaded as a classic root-absolute script', /<script src="\/src\/modules\/inventory\/ingredients\.js"><\/script>/.test(html));
  const auth = fs.readFileSync(path.join(ROOT, 'src/services/auth.js'), 'utf8');
  check('admin and sales login reveal the link, unless unticked for that user',
    /if\(\(u\.role==='admin'\|\|u\.role==='sales'\)&&\(typeof window\.glCan!=='function'\|\|window\.glCan\('page\.ingredients'\)\)\)\{var ni=\$\('nav-ingredients'\)/.test(auth));
  const perms = fs.readFileSync(path.join(ROOT, 'src/services/permissions-service.js'), 'utf8');
  const salesLists = perms.match(/sales:\s*\[[^\]]*\]|PERMISSIONS\.sales=\[[^\]]*\]/g) || [];
  check('sales may open the page (both sales page lists)', salesLists.length === 2 && salesLists.every((l) => /'ingredients'/.test(l)));
  check('the warehouse role and viewer may not (job quantities are formula-shaped)',
    !/var WAREHOUSE=\[[^\]]*'ingredients'/.test(perms) && !/viewer:\[[^\]]*'ingredients'/.test(perms));
  const mig = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20261211120000_ingredient_tracking.sql'), 'utf8');
  check('the migration grants no update on container quantity, status or location',
    !/grant update \([^)]*\b(qty_remaining|status|location_id|opened_at)\b/i.test(mig));
  check('the migration has a ROLLBACK note', /ROLLBACK:/.test(mig));

  // ── The QR library pin matches the npm file ──────────────────────
  const src = fs.readFileSync(path.join(ROOT, 'src/modules/inventory/ingredients.js'), 'utf8');
  const pin = (src.match(/var QR_SRI = '(sha384-[^']+)'/) || [])[1];
  check('qrcode-generator@1.4.4 and jsqr are on NODE_PATH', !!QR_LIB && !!JSQR, 'npm install qrcode-generator@1.4.4 jsqr@1.4.0 next to playwright');
  if (QR_LIB) {
    const want = 'sha384-' + crypto.createHash('sha384').update(fs.readFileSync(QR_LIB)).digest('base64');
    check('the pinned SRI hash is the hash of the npm file', pin === want, pin + ' vs ' + want);
  }

  await new Promise((r) => server.listen(PORT, r));
  const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  const context = await browser.newContext();
  const page = await context.newPage();
  // jsDelivr, served from node_modules. Integrity is still enforced by the
  // browser, so a wrong pin fails the label tests below. The route is removed
  // as soon as the library has loaded: while ANY Playwright route is active,
  // resource loads in a popup opened with window.open('') stall, which made
  // the label stylesheet silently never load in an earlier version of this test.
  await page.route('https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js', (route) => route.fulfill({
    status: 200, contentType: 'text/javascript', headers: { 'Access-Control-Allow-Origin': '*' },
    body: QR_LIB ? fs.readFileSync(QR_LIB) : 'window.qrcode=undefined'
  }));
  const errors = [];
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
  page.on('dialog', (d) => d.accept());

  // ── Deep link survives until staff sign in ────────────────────────
  await page.goto('http://127.0.0.1:' + PORT + '/?ing=gl-000142', { waitUntil: 'domcontentloaded' });
  const afterLoad = await page.evaluate(() => ({ url: location.search, kept: sessionStorage.getItem('gl-ing-open'), rec: !!document.getElementById('ing-record') }));
  check('the code is taken off the URL and kept for after login', afterLoad.url === '' && afterLoad.kept === 'GL-000142' && !afterLoad.rec, JSON.stringify(afterLoad));
  await page.evaluate(() => { window.currentUser = { id: 'u-1', email: 'dana@example.test', role: 'sales', name: 'Dana Floor' }; });
  await page.waitForSelector('#ing-record', { timeout: 6000 });
  const rec = await page.evaluate(() => ({ text: document.getElementById('ing-record').innerText, navs: window.__navs, xss: window.__xss === 1 }));
  check('signing in opens the Ingredients page and the scanned record', rec.navs.indexOf('ingredients') >= 0 && /GL-000142/.test(rec.text));
  const want = ['Container ID', 'GL-000142', 'Allen Mango AF19035', 'Client / job', 'Patizan — Mango Passionfruit V2', 'Contents', '2 × 1 kg bottles',
    'Quantity remaining', '1.6 kg', 'Supplier lot', 'L2611-04', 'Expiration / retest', 'Exp 06/30/2027', 'Location', 'R&D rack B — shelf 2',
    'Receiving status', 'Received — awaiting release', 'Received by / date', 'Dana Floor', 'SUPPORTING DOCUMENTS', 'Label photo'];
  const missing = want.filter((w) => rec.text.indexOf(w) === -1);
  check('the record shows every field of the SOP record table', !missing.length, 'missing: ' + missing.join(' | '));
  check('a note and a history line carrying script stay text', !rec.xss && /Keep cold <img/.test(rec.text) && /Spill <img/.test(rec.text));
  check('a container on hold offers Release, not Use', /Release/.test(rec.text) && !/➖ Use/.test(rec.text));

  // The one page load is over; load the QR library now, then drop the route.
  const qrLoaded = await page.evaluate(() => window.glIngInternals.ensureQr().then((f) => typeof f === 'function', (e) => 'error: ' + e.message));
  check('the QR library loads from jsDelivr with the pinned integrity hash', qrLoaded === true, String(qrLoaded));
  await page.unrouteAll();

  // ── Pure rules ────────────────────────────────────────────────────
  const pure = await page.evaluate(() => {
    const I = window.glIngInternals;
    const req = (o) => Object.assign({ required_qty: 10, unit: 'kg', order_status: 'needed' }, o || {});
    const al = (a, u, st, unit) => ({ qty_allocated: a, qty_used: u, container: { status: st, unit: unit || 'kg' } });
    return {
      needed: I.lineStatus(req(), []).status,
      ordered: I.lineStatus(req({ order_status: 'ordered' }), []).status,
      partial: I.lineStatus(req(), [al(4, 0, 'available')]).status,
      hold: I.lineStatus(req(), [al(6, 0, 'available'), al(4, 0, 'hold')]).status,
      available: I.lineStatus(req(), [al(10, 3, 'available')]).status,
      depleted: I.lineStatus(req(), [al(10, 10, 'depleted')]).status,
      lbOk: I.lineStatus(req({ required_qty: 22, unit: 'lb' }), [al(10, 0, 'available', 'kg')]),
      mixed: I.lineStatus(req(), [al(5, 0, 'available', 'L')]),
      scans: ['https://x.test/?ing=GL-000142', 'gl-000142', '142', ' GL-000142 ', 'https://x.test/?trace=LOT1', 'GL-12', ''].map(I.parseScan),
      conv: [I.convert(1, 'kg', 'lb'), I.convert(1, 'gal', 'L'), I.convert(1, 'kg', 'L')],
      keys: [I.ingKey('  Citric \t ACID '), I.ingKey('Citric acid anhydrous'), I.ingKey(null)],
      blk: [
        I.releaseBlockers({ identity_ok: true, packing_slip_ok: true, condition_ok: true }, []),
        I.releaseBlockers({ identity_ok: null, packing_slip_ok: false, condition_ok: true }, []),
        I.releaseBlockers({ identity_ok: true, packing_slip_ok: true, condition_ok: true, coa_required: true }, [{ kind: 'label_photo' }]),
        I.releaseBlockers({ identity_ok: true, packing_slip_ok: true, condition_ok: true, coa_required: true }, [{ kind: 'coa' }])
      ]
    };
  });
  check('no stock reserved: the stored Needed / Ordered', pure.needed === 'needed' && pure.ordered === 'ordered');
  check('some arrived: Partially received', pure.partial === 'partial');
  check('all here but part not released: Received — hold', pure.hold === 'hold');
  check('released stock covers the need: Available', pure.available === 'available');
  check('all of it used: Depleted', pure.depleted === 'depleted');
  check('10 kg covers 22 lb (22.05 lb), across units', pure.lbOk.status === 'available' && Math.abs(pure.lbOk.received - 22.0462) < 0.001, JSON.stringify(pure.lbOk));
  check('a litre reservation is never counted toward kilograms', pure.mixed.status === 'needed' && pure.mixed.mismatched === 1);
  check('a label link, the code, a typed number all resolve; other QR codes do not',
    JSON.stringify(pure.scans) === JSON.stringify(['GL-000142', 'GL-000142', 'GL-000142', 'GL-000142', null, null, null]), JSON.stringify(pure.scans));
  check('ingredient match rule: case and spacing ignored, any other difference is another ingredient',
    pure.keys[0] === 'citric acid' && pure.keys[1] === 'citric acid anhydrous' && pure.keys[2] === '', JSON.stringify(pure.keys));
  check('release needs all three checks passed: not checked and failed both block',
    pure.blk[0].length === 0 && JSON.stringify(pure.blk[1]) === JSON.stringify(['Identity not checked', 'Packing slip FAILED']), JSON.stringify(pure.blk));
  check('a required COA blocks release until a COA (not another document) is attached',
    JSON.stringify(pure.blk[2]) === JSON.stringify(['COA required but not attached']) && pure.blk[3].length === 0, JSON.stringify(pure.blk));
  check('unit conversion within a dimension only', Math.abs(pure.conv[0] - 2.20462) < 1e-4 && Math.abs(pure.conv[1] - 3.785411784) < 1e-9 && pure.conv[2] === null);

  // ── Use against the job reservation ───────────────────────────────
  await page.evaluate(() => { document.getElementById('ing-record').remove(); window.__writes = []; window.glOpenIngredient('GL-000143'); });
  await page.waitForSelector('#ing-record [data-ing="use"]', { timeout: 5000 });
  const reservedLine = await page.evaluate(() => document.getElementById('ing-record').innerText);
  check('the record shows how much is reserved for a job and how much is free',
    /1\.6 kg reserved/.test(reservedLine) && /0\.4 kg free/.test(reservedLine) && /Patizan — Mango Passionfruit V2/.test(reservedLine), reservedLine.slice(0, 600));
  await page.click('#ing-record [data-ing="use"]');
  await page.waitForSelector('#iu-qty');
  const useOpts = await page.evaluate(() => [...document.querySelectorAll('#iu-alloc option')].map((o) => o.textContent));
  check('Use offers the job reservation first, then unreserved stock', /Mango Passionfruit V2 \(1\.6 kg reserved\)/.test(useOpts[0] || '') && /Unreserved stock \(0\.4 kg free\)/.test(useOpts[1] || ''), JSON.stringify(useOpts));
  await page.fill('#iu-qty', '0.5');
  await page.fill('#iu-note', 'Batch 1L-3');
  await page.click('#ing-use-go');
  await page.waitForFunction(() => window.__writes.some((w) => w.table === 'ing_events'), null, { timeout: 5000 });
  const useW = await page.evaluate(() => window.__writes);
  const ev = useW.filter((w) => w.table === 'ing_events');
  check('Use writes one event naming the reservation', ev.length === 1 && ev[0].payload.kind === 'use' && ev[0].payload.qty === 0.5 &&
    ev[0].payload.allocation_id === 'a-143' && ev[0].payload.note === 'Batch 1L-3', JSON.stringify(ev));
  check('and never writes the container directly', !useW.some((w) => w.table === 'ing_containers'));

  // ── Fix A: Reserve offers only lines for the same ingredient ──────
  // GL-000143 is Allen Mango (kg). Citric acid (lb) is the same dimension
  // and still needs 10 lb, so only the ingredient keeps it out.
  await page.evaluate(() => { document.querySelectorAll('.ing-ov').forEach((o) => o.remove()); window.glOpenIngredient('GL-000143'); });
  await page.waitForSelector('#ing-record [data-ing="reserve"]', { timeout: 5000 });
  await page.click('#ing-record [data-ing="reserve"]');
  await page.waitForSelector('#ing-reserve', { timeout: 5000 });
  const rsvMango = await page.evaluate(() => ({ text: document.getElementById('ing-reserve').innerText, opts: [...document.querySelectorAll('#irv-line option')].map((o) => o.textContent) }));
  check('fix A: mango stock is never offered the citric acid line', !rsvMango.opts.some((t) => /Citric/i.test(t)) && /No open job line for Patizan needs more Allen Mango/.test(rsvMango.text), JSON.stringify(rsvMango));
  // GL-000144 is "citric  ACID": the same ingredient by the rule.
  await page.evaluate(() => { document.querySelectorAll('.ing-ov').forEach((o) => o.remove()); window.glOpenIngredient('GL-000144'); });
  await page.waitForSelector('#ing-record [data-ing="reserve"]', { timeout: 5000 });
  const rec144 = await page.evaluate(() => ({ text: document.getElementById('ing-record').innerText, release: !!document.querySelector('#ing-record [data-ing="release"]'), inspect: !!document.querySelector('#ing-record [data-ing="inspect"]') }));
  await page.click('#ing-record [data-ing="reserve"]');
  await page.waitForSelector('#irv-line', { timeout: 5000 });
  const rsvCitric = await page.evaluate(() => [...document.querySelectorAll('#irv-line option')].map((o) => o.textContent));
  check('fix A: citric acid stock is offered the citric acid line, and only that', rsvCitric.length === 1 && /Citric acid/.test(rsvCitric[0]), JSON.stringify(rsvCitric));

  // ── Fix B: no release until checks pass and the COA is attached ───
  check('fix B: the record shows not checked and failed, and why it cannot be released',
    /Identity not checked/.test(rec144.text) && /Condition ✗ failed/.test(rec144.text) && /COA required/.test(rec144.text) &&
    /Cannot be released yet: Identity not checked; Condition FAILED; COA required but not attached/.test(rec144.text), rec144.text.slice(0, 900));
  check('fix B: no Release button while a check is not passed; Record checks is offered', !rec144.release && rec144.inspect);
  await page.evaluate(() => { document.getElementById('ing-reserve') && document.getElementById('ing-reserve').remove(); window.__writes = []; });
  await page.click('#ing-record [data-ing="inspect"]');
  await page.waitForSelector('#ik-id', { timeout: 5000 });
  const ikStart = await page.evaluate(() => ['#ik-id', '#ik-slip', '#ik-cond'].map((s) => document.querySelector(s).value).concat([document.querySelector('#ik-coa').checked]));
  check('fix B: Record checks opens on the stored states (not checked, passed, failed, COA required)', JSON.stringify(ikStart) === JSON.stringify(['', 'pass', 'fail', true]), JSON.stringify(ikStart));
  await page.selectOption('#ik-id', 'pass'); await page.selectOption('#ik-slip', ''); await page.selectOption('#ik-cond', 'fail');
  await page.click('#ing-inspect .cbtn.pri');
  await page.waitForFunction(() => window.__writes.some((w) => w.table === 'ing_containers' && w.op === 'update'), null, { timeout: 5000 });
  const ikW = (await page.evaluate(() => window.__writes)).filter((w) => w.table === 'ing_containers' && w.op === 'update');
  check('fix B: Record checks writes passed / not checked / failed as true / null / false, for this container only',
    ikW.length === 1 && ikW[0].payload.identity_ok === true && ikW[0].payload.packing_slip_ok === null && ikW[0].payload.condition_ok === false &&
    ikW[0].payload.coa_required === true && ikW[0].payload.coa_override_reason === null && JSON.stringify(ikW[0].filters) === JSON.stringify([['id', 'k-144']]), JSON.stringify(ikW));

  // ── Container list: escaped, reserved shown ───────────────────────
  await page.evaluate(() => { document.querySelectorAll('.ing-ov').forEach((o) => o.remove()); window.glRenderIngredients(); });
  await page.waitForSelector('#ing-body table', { timeout: 5000 });
  const list = await page.evaluate(() => ({ text: document.getElementById('ing-body').innerText, xss: window.__xss === 1 || !!document.querySelector('#cpg-ingredients img') }));
  check('the container list shows every container, escaped', /GL-000142/.test(list.text) && /GL-000150/.test(list.text) && /Evil <img/.test(list.text) && !list.xss);

  // ── Fix A at receiving: a line for another ingredient is refused ──
  await page.evaluate(() => { window.__writes = []; });
  await page.click('[data-ing="receive"]');
  await page.waitForSelector('#ir-save');
  await page.selectOption('#ir-owner', 'c-pat');
  await page.selectOption('#ir-job', 'p-mpf');
  await page.fill('#ir-ing', 'citric');
  const typedOpts = await page.evaluate(() => [...document.querySelectorAll('#ir-line option')].map((o) => o.textContent));
  check('fix A: typing the ingredient narrows the job lines to that ingredient', typedOpts.length === 2 && /Citric acid/.test(typedOpts[1]), JSON.stringify(typedOpts));
  await page.fill('#ir-ing', '');
  await page.selectOption('#ir-line', 'r-mango');
  // A name changed without the list following (autofill, a script): the
  // save itself must refuse it.
  await page.evaluate(() => { document.getElementById('ir-ing').value = 'Citric acid'; });
  await page.fill('#ir-qty', '1');
  await page.click('#ir-save');
  await page.waitForFunction(() => /The job line is for Allen Mango AF19035/.test(document.getElementById('ing-receive').innerText), null, { timeout: 5000 });
  check('fix A: receiving a different ingredient against a job line is refused, and nothing is saved',
    !(await page.evaluate(() => window.__writes.length)));
  const insDefault = await page.evaluate(() => ['#ir-ok-id', '#ir-ok-slip', '#ir-ok-cond'].map((s) => document.querySelector(s).value));
  check('fix B: the receiving checks start as Not checked, not as failed', JSON.stringify(insDefault) === JSON.stringify(['', '', '']), JSON.stringify(insDefault));
  check('COA required is ticked by default (every ingredient needs one)', await page.isChecked('#ir-coa'));
  await page.selectOption('#ir-line', '');
  await page.uncheck('#ir-coa');
  await page.click('#ir-save');
  await page.waitForFunction(() => /Give a reason for releasing without a COA/.test(document.getElementById('ing-receive').innerText), null, { timeout: 5000 });
  check('a COA override without a reason is refused, and nothing is saved', !(await page.evaluate(() => window.__writes.length)));
  await page.evaluate(() => { document.getElementById('ing-receive').remove(); });

  // ── Receive 3 identical containers for a job line ─────────────────
  await page.evaluate(() => { window.__writes = []; window.__xss = 0; });
  await page.click('[data-ing="receive"]');
  await page.waitForSelector('#ir-save');
  await page.selectOption('#ir-owner', 'c-pat');
  await page.selectOption('#ir-job', 'p-mpf');
  const lineOpts = await page.evaluate(() => [...document.querySelectorAll('#ir-line option')].map((o) => o.textContent));
  check('the job line list shows what the job still needs', lineOpts.some((t) => /Allen Mango AF19035 \(needs 2 kg\)/.test(t)), JSON.stringify(lineOpts));
  await page.selectOption('#ir-line', 'r-mango');
  check('choosing the line fills the ingredient', (await page.inputValue('#ir-ing')) === 'Allen Mango AF19035');
  await page.fill('#ir-lot', 'L2612-09');
  await page.fill('#ir-contents', '1 kg bottle');
  await page.fill('#ir-qty', '1');
  await page.fill('#ir-n', '3');
  await page.fill('#ir-exp', '2027-07-31');
  await page.selectOption('#ir-loc', 'l-c1');
  await page.selectOption('#ir-ok-id', 'pass'); await page.selectOption('#ir-ok-slip', 'pass'); await page.selectOption('#ir-ok-cond', 'fail');
  await page.setInputFiles('#ir-f-label', { name: 'label.jpg', mimeType: 'image/jpeg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
  const popupP = context.waitForEvent('page', { timeout: 8000 });
  await page.click('#ir-save');
  const popup = await popupP;
  await popup.waitForSelector('.lbl', { timeout: 8000 });
  await page.waitForFunction(() => /Received 3 containers/.test((document.getElementById('ing-receive') || {}).innerText || ''), null, { timeout: 8000 });
  const rw = await page.evaluate(() => window.__writes);
  const ins = rw.filter((w) => w.table === 'ing_containers' && w.op === 'insert');
  const rowsIn = ins.length ? ins[0].payload : [];
  check('3 identical containers are 3 rows in one insert', ins.length === 1 && Array.isArray(rowsIn) && rowsIn.length === 3);
  const owned = ['status', 'container_code', 'qty_remaining', 'received_by', 'received_at', 'released_at', 'opened_at'];
  check('the page never sends what the server owns (status, code, remaining, receipt)',
    rowsIn.every((r) => owned.every((k) => !(k in r))), JSON.stringify(rowsIn[0]));
  check('each row carries owner, job, quantity, unit, location and inspection',
    rowsIn.every((r) => r.client_id === 'c-pat' && r.project_id === 'p-mpf' && r.qty_received === 1 && r.unit === 'kg' && r.location_id === 'l-c1' &&
      r.supplier_lot === 'L2612-09' && r.expiry_date === '2027-07-31' &&
      r.identity_ok === true && r.packing_slip_ok === true && r.condition_ok === false && r.coa_required === true && r.coa_override_reason === null), JSON.stringify(rowsIn[0]));
  const docs = rw.filter((w) => w.table === 'ing_documents');
  const ups = rw.filter((w) => w.table === 'storage:ingredient-docs');
  check('the label photo is uploaded once and attached to all 3', ups.length === 1 && docs.length === 1 && docs[0].payload.length === 3 &&
    docs[0].payload.every((d) => d.kind === 'label_photo' && d.path === ups[0].payload) && /^containers\/[^/]+\//.test(ups[0].payload), JSON.stringify(docs));
  const allocs = rw.filter((w) => w.table === 'ing_allocations');
  check('it reserves only what the job still needs (2 kg of the 3 received: 1 + 1)',
    allocs.length === 2 && allocs.map((a) => a.payload.qty_allocated).join(',') === '1,1' && allocs.every((a) => a.payload.requirement_id === 'r-mango'),
    JSON.stringify(allocs.map((a) => a.payload)));

  // ── Labels ────────────────────────────────────────────────────────
  const labels = await popup.evaluate(() => [...document.querySelectorAll('.lbl')].map((l) => ({
    text: l.innerText, svg: l.querySelector('svg') ? l.querySelector('svg').outerHTML : '', cls: l.className })));
  check('one label per container', labels.length === 3, String(labels.length));
  const L0 = labels[0] || { text: '' };
  check('the label is readable without a phone: ID, ingredient, client/job, quantity',
    /GL-000\d+/.test(L0.text) && /Allen Mango AF19035/.test(L0.text) && /Patizan — Mango Passionfruit V2/.test(L0.text) && /1 kg · 1 kg bottle/.test(L0.text), L0.text);
  check('a held container says so on the label', /ON HOLD UNTIL RELEASED/.test(L0.text));
  check('the popup links its stylesheet (no inline <style> for the CSP to block)',
    await popup.evaluate(() => !!document.querySelector('link[href$="/gl-print-ing-label.css"]') && !document.querySelector('style')));
  await popup.waitForFunction(() => document.styleSheets.length > 0, null, { timeout: 5000 }).catch(() => {});
  const size = await popup.evaluate(() => { const l = document.querySelector('.lbl'); const q = l.querySelector('svg'); return { w: l.getBoundingClientRect().width, q: q.getBoundingClientRect().width }; });
  check('the stylesheet applies: a 4 x 2 in label with a 1.8 in QR', Math.abs(size.w - 384) < 2 && Math.abs(size.q - 172.8) < 2, JSON.stringify(size));
  const codes = labels.map((l) => (l.text.match(/GL-\d{6,}/) || [])[0]);
  const decoded = [];
  for (const l of labels) {
    decoded.push(await page.evaluate(async (svg) => {
      const img = new Image();
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      await img.decode();
      const c = document.createElement('canvas'); c.width = 400; c.height = 400;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 400, 400); g.drawImage(img, 0, 0, 400, 400);
      const d = g.getImageData(0, 0, 400, 400);
      const r = window.jsQR ? window.jsQR(d.data, 400, 400) : null;
      return r ? r.data : null;
    }, l.svg));
  }
  check('every QR decodes to the live-record link of its own container',
    decoded.length === 3 && decoded.every((d, i) => d === 'http://127.0.0.1:' + PORT + '/?ing=' + codes[i]), JSON.stringify(decoded));
  const labelEv = (await page.evaluate(() => window.__writes)).filter((w) => w.table === 'ing_events' && w.payload.kind === 'label');
  check('printing is recorded in each container\'s history', labelEv.length === 3);
  await popup.close();

  // ── Job dashboard ─────────────────────────────────────────────────
  await page.evaluate(() => { document.querySelectorAll('.ing-ov').forEach((o) => o.remove()); });
  await page.click('[data-ing="tab"][data-arg="jobs"]');
  await page.waitForSelector('#ing-body table', { timeout: 5000 });
  const jobs = await page.evaluate(() => document.getElementById('ing-body').innerText);
  check('the dashboard compares required with received, used, available and on hold',
    /Patizan — Mango Passionfruit V2/.test(jobs) && /Allen Mango AF19035/.test(jobs) && /Partially received/.test(jobs) && /short 2 kg/.test(jobs), jobs.slice(0, 700));
  check('a line nothing has arrived for shows its stored status', /Citric acid[\s\S]*Needed/.test(jobs));

  check('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();
  server.close();
  console.log('\n' + (failures ? failures + ' FAILED' : 'All passed'));
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
