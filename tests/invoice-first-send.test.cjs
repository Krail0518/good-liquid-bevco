/*
 * invoice-first-send.test.cjs — the first email starts an invoice's due date,
 * and every status change is logged.
 *
 * WHY THIS EXISTS
 * ---------------
 * GL-20261129 was created Dec 7 due that day and first emailed Dec 28, so the
 * client's first copy said OVERDUE, and nothing recorded who had set it.
 *
 * Run:  node tests/invoice-first-send.test.cjs
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { indexCore } = require('./_sources.cjs');
const src = indexCore();
const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations',
  '20261229200000_invoice_first_send_and_status_log.sql'), 'utf8');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  PASS  ' + name);
  else { console.log('  FAIL  ' + name + (detail ? '\n          ' + detail : '')); failures++; }
}
function grab(name) {
  const start = src.indexOf('function ' + name);
  if (start === -1) return '';
  let depth = 0, seen = false;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') { depth++; seen = true; }
    else if (src[i] === '}') { depth--; if (seen && depth === 0) return src.slice(start, i + 1); }
  }
  return '';
}

(async () => {
  const code = 'async ' + grab('glInvoicePrepareFirstSend') + '\nasync ' + grab('glInvoiceMarkSent');
  const run = async (reply, fn) => {
    const inv = { id: 'GL-1', dueDate: '2026-12-07', status: 'overdue' }, calls = [];
    const ctx = { console: { warn() {} }, window: { supa: { rpc: async (n, a) => {
      calls.push([n, a.p_invoice_number]); if (reply instanceof Error) throw reply; return reply; } } } };
    vm.runInNewContext(code + '\nthis.f=' + fn, ctx);
    return { ret: await ctx.f(inv), inv, calls };
  };
  let r = await run({ data: { due_date: '2026-12-28', status: 'pending' }, error: null }, 'glInvoicePrepareFirstSend');
  check('the invoice on screen takes the new due date and status', r.ret === true && r.inv.dueDate === '2026-12-28' && r.inv.status === 'pending');
  check('it asks for this invoice', JSON.stringify(r.calls) === '[["gl_invoice_prepare_first_send","GL-1"]]');
  for (const [label, bad] of [['a server error', { data: null, error: { message: 'x' } }], ['no data', { data: null, error: null }], ['a network failure', new Error('down')]]) {
    r = await run(bad, 'glInvoicePrepareFirstSend');
    check(label + ' changes nothing and does not throw', r.ret === false && r.inv.dueDate === '2026-12-07' && r.inv.status === 'overdue');
    r = await run(bad, 'glInvoiceMarkSent');
    check(label + ' while recording the send is reported', r.ret === false);
  }

  for (const fn of ['openSendInvoiceModal', 'bulkSendInvoices']) {
    const body = grab(fn);
    const at = s => body.indexOf(s);
    const prep = at('await glInvoicePrepareFirstSend('), pdf = at('await generateInvoicePdfBlob('),
      mail = at('await sendMailgunEmail('), ok = body.indexOf('if(ok){', mail), mark = at('await glInvoiceMarkSent(');
    check(fn + ': date is set before the PDF is built', prep > 0 && prep < pdf, prep + ' / ' + pdf);
    check(fn + ': marked sent only after the email succeeded', mail > 0 && ok > mail && mark > ok, [mail, ok, mark].join(' / '));
  }

  check('both functions refuse viewers, warehouse logins and customers',
    (sql.match(/not public\.is_gl_staff\(\) or public\.gl_is_viewer\(\) or public\.gl_is_warehouse\(\)/g) || []).length === 2);
  check('a trigger logs status changes', /after update on public\.invoices[\s\S]*old\.status is distinct from new\.status[\s\S]*gl_audit_invoice_status/.test(sql));

  console.log(failures ? '\n' + failures + ' FAILED' : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
