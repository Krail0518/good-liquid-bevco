/*
 * invoice-partial-payment.test.cjs — a part-paid invoice must say so.
 *
 * GL-1048 was a $10,300 invoice with a $5,150 deposit recorded. Every version
 * of the invoice (CRM screen, printed PDF, emailed body, emailed PDF, public
 * link) showed "PARTIAL" in the badge and then "Total Due $10,300.00", so the
 * customer was asked for money they had already paid. Reminder emails did the
 * same. This renders each version from the real page and reads the totals.
 *
 *   NODE_PATH=/tmp/pw/node_modules node tests/invoice-partial-payment.test.cjs
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = process.env.REPO_ROOT || path.resolve(__dirname, '..');
const PORT = Number(process.env.PARTIAL_PAYMENT_PORT || 8817);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let p = decodeURIComponent(req.url.split('?')[0]);
      if (p === '/' || p === '') p = '/index.html';
      const file = path.join(ROOT, path.normalize(p));
      if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('no'); return; }
      fs.readFile(file, (err, buf) => {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
        res.end(buf);
      });
    });
    srv.listen(PORT, () => resolve(srv));
  });
}

const failures = [];
function check(name, ok, detail) {
  if (ok) console.log(`  PASS: ${name}`);
  else { console.log(`  FAIL: ${name}${detail ? ' — ' + detail : ''}`); failures.push(name); }
}

const LINES = [{ desc: 'Canning 12oz Sleek', qty: 1100, unit: 'case', unitPrice: 9.3636, total: 10300 }];
const CASES = [
  { id: 'T-PART', status: 'partial', amount: 10300, paidAmount: 4000 },
  { id: 'T-OPEN', status: 'pending', amount: 10300, paidAmount: 0 },
  { id: 'T-PAID', status: 'paid', amount: 10300, paidAmount: 10300 },
];

function checkTotals(where, id, raw) {
  const text = String(raw || '').replace(/\s+/g, ' ');
  const tail = text.slice(-900);
  if (id === 'T-OPEN') {
    check(`${where}: an unpaid invoice still reads Total Due $10,300.00`, /Total Due:? ?\$10,300\.00/.test(text), tail);
    check(`${where}: an unpaid invoice has no payments line`, !/Payments Received/.test(text), tail);
    return;
  }
  const paid = id === 'T-PART' ? '4,000' : '10,300';
  const due = id === 'T-PART' ? '6,300' : '0';
  const label = id === 'T-PART' ? 'part-paid' : 'paid';
  check(`${where}: ${label} shows the invoice total`, /Invoice Total:? ?\$10,300\.00/.test(text), tail);
  check(`${where}: ${label} shows $${paid}.00 received`, new RegExp(`Payments Received:? ?[−-]\\$${paid}\\.00`).test(text), tail);
  check(`${where}: ${label} shows balance due $${due}.00`, new RegExp(`Balance Due:? ?\\$${due}\\.00`).test(text), tail);
  check(`${where}: ${label} no longer claims the full amount is due`, !/Total Due/.test(text), tail);
}

async function main() {
  const server = await startServer();
  const browser = await chromium.launch({
    executablePath: process.env.PW_CHROMIUM || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => typeof window.generateInvoicePdfBlob === 'function' &&
      typeof window.openSendInvoiceModal === 'function' && typeof window.glScheduleFollowup === 'function', null, { timeout: 20000 });

    const out = await page.evaluate(async ({ cases, lines }) => {
      const strip = (html) => new DOMParser().parseFromString(html.replace(/<\/(td|div|tr)>/g, ' $&'), 'text/html').body.textContent;
      clients.push({ id: 'T-CLIENT', name: 'Test Brand', contact: 'Pat Lee', email: 'pat@example.com' });
      cases.forEach((c) => invoices.push(Object.assign({
        supaId: 'supa-' + c.id, client: 'T-CLIENT', clientName: 'Test Brand', svc: 'Canning',
        date: '2026-01-05', dueDate: '2026-01-05', paymentTerms: 'Due on receipt', notes: '', lines,
      }, c)));

      // jsPDF comes from a CDN; record the text it is asked to draw instead.
      let drawn = [];
      window.jspdf = { jsPDF: function () {
        return new Proxy({}, { get: (_, k) => {
          if (k === 'text') return (t) => { drawn.push([].concat(t).join(' ')); };
          if (k === 'splitTextToSize') return (t) => [String(t)];
          if (k === 'getTextWidth') return () => 40;
          if (k === 'output') return () => new Blob([new Uint8Array(4000)]);
          return () => {};
        } });
      } };

      const res = {};
      for (const c of cases) {
        const r = res[c.id] = {};
        viewInvoice(c.id);
        r.screen = strip(document.getElementById('inv-detail-content').innerHTML);
        let printed = '';
        const realOpen = window.open;
        window.open = () => ({ document: { open() {}, write(h) { printed += h; }, close() {} }, focus() {}, print() {} });
        await downloadInvoicePDF(c.id);
        window.open = realOpen;
        r.print = strip(printed);
        r.email = strip(buildInvoiceEmailHtml(c.id));
        drawn = [];
        await window.generateInvoicePdfBlob(c.id);
        r.pdf = drawn.join(' ');
        openSendInvoiceModal(c.id);
        r.subject = document.getElementById('gl-si-subject').value;
        r.message = document.getElementById('gl-si-message').value;
        document.getElementById('gl-send-inv-modal').remove();
        await window.glScheduleFollowup(c.id);
        const m = document.getElementById('gl-sched-modal');
        r.followup = m ? Array.from(m.querySelectorAll('textarea')).map((t) => t.value).join(' ') : '';
        if (m) m.remove();
      }
      return res;
    }, { cases: CASES, lines: LINES });

    for (const c of CASES) {
      const r = out[c.id];
      checkTotals('CRM screen', c.id, r.screen);
      checkTotals('Printed PDF', c.id, r.print);
      checkTotals('Email body', c.id, r.email);
      checkTotals('Emailed PDF', c.id, r.pdf);
    }
    const part = out['T-PART'];
    check('Send Invoice subject asks for the balance', /\$6,300\.00/.test(part.subject) && !/10,300/.test(part.subject), part.subject);
    check('Send Invoice message states total, received and balance',
      /\$10,300\.00/.test(part.message) && /\$4,000\.00/.test(part.message) && /\$6,300\.00/.test(part.message), part.message);
    check('Send Invoice on an unpaid invoice still asks for the full amount', /\$10,300\.00/.test(out['T-OPEN'].subject), out['T-OPEN'].subject);
    check('Scheduled follow-up asks for the balance', /6,300/.test(part.followup) && !/10,300/.test(part.followup), part.followup);

    // The public link, as the customer opens it: no login, one RPC.
    for (const c of CASES) {
      const pub = await browser.newPage();
      pub.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
      await pub.route('**/rest/v1/rpc/get_shared_invoice*', (route) => route.fulfill({
        status: 200, contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
        body: JSON.stringify([{ id: 'supa-' + c.id, invoice_number: c.id, client_name: 'Test Brand', status: c.status,
          amount: c.amount, paid_amount: c.paidAmount || null, invoice_date: '2026-01-05', due_date: '2026-01-05', line_items: LINES }]),
      }));
      await pub.goto(`http://127.0.0.1:${PORT}/index.html?invoice_view=test-token`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await pub.waitForSelector('#gl-pub-print', { timeout: 20000 });
      checkTotals('Public link', c.id, await pub.evaluate(() => document.body.innerText));
      await pub.close();
    }
    check('no page errors', errors.length === 0, errors.join(' | '));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(failures.length ? `\n${failures.length} FAILED` : '\nAll part-paid invoice checks passed.');
  process.exit(failures.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
