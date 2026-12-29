/*
 * wh-billing.test.mjs — the warehouse billing math the monthly auto-invoice
 * job runs (supabase/functions/_shared/wh-billing.mjs).
 *
 * The job must bill exactly what the Billing tab shows, so these pin the
 * page's rules: storage is by the day from December 2026 on, a pull is billed in
 * the month it happened, Good Liquid's own packaging is never billed, days are
 * Florida days, and every value that reaches the email is escaped.
 *
 * Run: node tests/wh-billing.test.mjs
 */
import {
  billMonth, billLines, dueDate, emailHtml, monthLabel, PRORATE_FROM, nextInvoiceNumber, nyDay, previousMonth,
} from '../supabase/functions/_shared/wh-billing.mjs';
import fs from 'node:fs';

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '\n          ' + detail : '')); }
}

const A = 'client-a', B = 'client-b';
const sku = (cid, name) => ({ client_id: cid, upc_sku: 'SKU', description: 'Cans', client: cid ? { name } : null });
const pallets = {
  p1: { pallet_tag: 'GL-P-000001', sku: sku(A, 'Atlas') },  // all of October
  p2: { pallet_tag: 'GL-P-000002', sku: sku(A, 'Atlas') },    // in Oct 31, 10pm ET
  p3: { pallet_tag: 'GL-P-000003', sku: sku(A, 'Atlas') },    // pulled Oct 10
  p4: { pallet_tag: 'GL-P-000004', sku: sku(B, 'Perico') },   // arrives Nov 2
  p5: { pallet_tag: 'GL-P-000005', sku: sku(null) },          // our packaging
  p6: { pallet_tag: 'GL-P-000006', sku: sku(B, 'Perico') },   // pulled Sep 30
};
const mv = (seq, pid, from, to, at, transfer) => ({ seq, pallet_id: pid, from_location: from, to_location: to, at, transfer: transfer || null });
const moves = [
  mv(1, 'p1', 'good_liquid', 'conri', '2026-09-20T15:00:00Z'),
  mv(2, 'p2', 'good_liquid', 'conri', '2026-11-01T02:00:00Z'),          // = Oct 31 22:00 ET
  mv(3, 'p3', 'good_liquid', 'conri', '2026-09-01T15:00:00Z'),
  mv(4, 'p3', 'conri', 'shipped', '2026-10-12T15:00:00Z', { type: 'outbound', transfer_number: 'GL-TR-1', scheduled_at: '2026-10-10T14:00:00Z', completed_at: '2026-10-12T15:00:00Z' }),
  mv(5, 'p4', 'good_liquid', 'conri', '2026-11-02T15:00:00Z'),
  mv(6, 'p5', 'good_liquid', 'conri', '2026-09-01T15:00:00Z'),
  mv(7, 'p6', 'good_liquid', 'conri', '2026-09-01T15:00:00Z'),
  mv(8, 'p6', 'conri', 'good_liquid', '2026-10-01T03:00:00Z'),          // = Sep 30 23:00 ET
];
const rates = (cid) => (cid === B ? { storage: 25, pull: 10 } : { storage: 30, pull: 15 });
const oct = billMonth(moves, pallets, '2026-10', rates);
const atlas = oct.find((o) => o.client_id === A);
const own = oct.find((o) => !o.billable);

console.log('billMonth\n');
check('Atlas: 3 pallets stored in October (any part of the month counts)', atlas && atlas.stored.length === 3, JSON.stringify(atlas && atlas.stored.map((x) => x.pallet_tag)));
check('a pallet arriving 10pm ET on Oct 31 is October, not November (Florida days)', atlas.stored.some((x) => x.pallet_tag === 'GL-P-000002'));
check('a pull is dated by its appointment when that came first', atlas.pulls.length === 1 && atlas.pulls[0].day === '2026-10-10', JSON.stringify(atlas.pulls));
check('Atlas total = 3 × $30 + 1 × $15 = $105', atlas.total === 105, String(atlas.total));
check('Perico: pulled 11pm ET Sep 30 and next pallet arrives Nov 2 → nothing in October', !oct.find((o) => o.client_id === B));
check('Good Liquid packaging listed but not billable, at $0', own && own.billable === false && own.total === 0);
check('billable owners sort first', oct[0].billable === true);
const nov = billMonth(moves, pallets, '2026-11', rates);
check('client rate override applies (Perico Nov: 1 × $25)', nov.find((o) => o.client_id === B).total === 25);

console.log('\nbillLines / invoice fields\n');
const lines = billLines(atlas, '2026-10');
check('two lines: storage then pulls', lines.length === 2 && /^Warehouse storage, October 2026: 3 pallets/.test(lines[0].desc) && /^Pallet pulls, October 2026: 1 pallet \(/.test(lines[1].desc), JSON.stringify(lines));
check('the line names our own pallet codes', lines[0].desc.includes('GL-P-000001'));
check('line totals match the bill', lines[0].total === 90 && lines[1].total === 15);
check('same description format as the manual invoices (dedupe relies on it)',
  /^(Warehouse storage|Pallet pulls), October 2026:/.test(lines[0].desc));
check('Due on receipt → due today', dueDate('Due on receipt', '2026-12-01') === '2026-12-01');
check('Net 30 → 30 days later, across a month end', dueDate('Net 30', '2026-12-01') === '2026-12-31');
check('next invoice number is one above the highest', nextInvoiceNumber(['GL-20261110', 'GL-20261112', 'GL-1004', null]) === 'GL-20261113');
check('monthLabel', monthLabel('2026-10') === 'October 2026');

console.log('\nperiod (Florida time)\n');
check('Dec 1, 9am ET bills November', previousMonth(new Date('2026-12-01T14:00:00Z')) === '2026-11');
check('Jan 1 bills December of the year before', previousMonth(new Date('2027-01-01T14:00:00Z')) === '2026-12');
check('11pm ET on Nov 30 is still November in Florida', nyDay('2026-12-01T04:00:00Z') === '2026-11-30');

console.log('\nproration (every client, automatic from December 2026)\n');
{
  // Cure, December 2026: 24 pallets in 12/07, 1 on 12/08, 1 on 12/15, 9 on 12/23.
  const C = 'cure', P = {}, M = [];
  [[7, 24, 'Empty Cans'], [8, 1, 'Can Lids'], [15, 1, 'Can Lids'], [23, 9, 'Case Trays']].forEach(([d, n, what]) => { for (let i = 0; i < n; i++) {
    const id = 'c' + M.length; P[id] = { pallet_tag: 'GL-P-' + String(45 + M.length).padStart(6, '0'), sku: { ...sku(C, 'Cure'), description: what } };
    M.push(mv(M.length + 1, id, 'good_liquid', 'conri', '2026-12-' + String(d).padStart(2, '0') + 'T13:00:00Z')); } });
  const r0 = () => ({ storage: 30, pull: 0 });
  const o = billMonth(M, P, '2026-12', r0)[0], L = billLines(o, '2026-12');
  check('days counted from arrival to month end, arrival day included', L.map((l) => l.qty + '@' + l.unitPrice).join(' ') === '24@24.19 1@23.23 1@16.45 9@8.71', JSON.stringify(L));
  check('prorated total is $698.63 and equals the lines', o.total === 698.63 && Math.round(L.reduce((a, l) => a + l.qty * l.unitPrice, 0) * 100) === 69863 &&
    Math.round(L.reduce((a, l) => a + l.total, 0) * 100) === 69863, String(o.total));
  check('prorated lines keep the wording the duplicate check looks for', L.every((l) => /^Warehouse storage, December 2026: /.test(l.desc)) && /prorated 25 of 31 days/.test(L[0].desc));
  check('each line names the product and the arrival date', L.map((l) => l.desc.replace(/^.*2026: | \(.*$/g, '')).join(' | ') ===
    '24 pallets of Empty Cans, arrived 12/07/2026, prorated 25 of 31 days | 1 pallet of Can Lids, arrived 12/08/2026, prorated 24 of 31 days | ' +
    '1 pallet of Can Lids, arrived 12/15/2026, prorated 17 of 31 days | 9 pallets of Case Trays, arrived 12/23/2026, prorated 9 of 31 days', JSON.stringify(L.map((l) => l.desc)));
  const two = billMonth(M, { ...P, c0: { ...P.c0, sku: { ...P.c0.sku, description: 'Berry Cans' } } }, '2026-12', r0)[0], L2 = billLines(two, '2026-12');
  check('two products on one date get their own lines, same total', L2.length === 5 && Math.round(L2.reduce((a, l) => a + l.total, 0) * 100) === 69863, JSON.stringify(L2));
  // Any client, with pallets from before and new ones in the same month.
  const mix = { a: { pallet_tag: 'GL-P-000033', sku: sku('perico', 'PERICO') }, b: { pallet_tag: 'GL-P-000099', sku: sku('perico', 'PERICO') } };
  const mm = billMonth([mv(1, 'a', 'good_liquid', 'conri', '2026-10-20T15:00:00Z'), mv(2, 'b', 'good_liquid', 'conri', '2027-02-15T15:00:00Z')], mix, '2027-02', r0)[0];
  const ml = billLines(mm, '2027-02');
  check('another client is prorated with no setting: old pallet full, new one 14 of 28 days', mm.total === 45 && ml.map((l) => l.qty + '@' + l.unitPrice).join(' ') === '1@30 1@15' &&
    /: 1 pallet \(GL-P-000033\)$/.test(ml[0].desc) && /prorated 14 of 28 days/.test(ml[1].desc), JSON.stringify(ml));
  check('in on the 1st, or there all month, is the full rate with no prorated line', billMonth([mv(1, 'a', 'good_liquid', 'conri', '2026-12-01T15:00:00Z')], mix, '2026-12', r0)[0].total === 30);
  check('months before December 2026 stay whole months', billMonth([mv(1, 'a', 'good_liquid', 'conri', '2026-10-20T15:00:00Z')], mix, '2026-10', r0)[0].total === 30);
  check('January is a full month again', billMonth(M, P, '2027-01', r0)[0].total === 1050);
  const out = billMonth(M.slice(0, 1).concat(mv(99, 'c0', 'conri', 'shipped', '2026-12-10T15:00:00Z')), P, '2026-12', r0)[0];
  check('a pallet that leaves is charged only for the days it was there', out.stored[0].days === 4 && out.total === 3.87, JSON.stringify(out));
  check('and its line says when it left', /arrived 12\/07\/2026, left 12\/10\/2026, prorated 4 of 31 days/.test(billLines(out, '2026-12')[0].desc), billLines(out, '2026-12')[0].desc);
}

console.log('\nemail escaping\n');
const evil = { name: '<img src=x onerror=alert(1)>', legal_name: '', contact_name: '"><script>x</script>', email: 'a@b.c', street: '<b>1</b>' };
const html = emailHtml({ invoice_number: 'GL-1', amount: 1, status: 'pending', invoice_date: '2026-12-01', due_date: '2026-12-01', payment_terms: 'Due on receipt',
  line_items: [{ desc: '<script>alert(1)</script>', qty: 1, unitPrice: 1, unit: 'pallet', total: 1 }] }, evil, '2026-11', 'https://x/?invoice_view="onmouseover=1');
check('no raw tags from client data or line descriptions', !/<script|<img|<b>1/.test(html));
check('pay link attribute cannot be broken out of', !html.includes('"onmouseover'));

console.log('\nwiring\n');
const fn = fs.readFileSync(new URL('../supabase/functions/wh-monthly-billing/index.ts', import.meta.url), 'utf8');
check('real runs need admin; previews and dry runs need staff', /requireStaff\(req, \{ role: dryRun \|\| previewTo \? 'staff' : 'admin' \}\)/.test(fn));
check('skips a month already marked billed', /wh_billing_statements'\)\.select\('invoice_ref,amount'\)/.test(fn));
check('skips a client with a hand-made storage invoice for the month', /existingInvoice\(db, o\.client_id, ym\)/.test(fn));
check('previews render even a month already billed (they write nothing)', /st.data && !previewTo/.test(fn) && /ex && !previewTo/.test(fn));
{
  // The page and the job must agree: same rule, same start month.
  const page = fs.readFileSync(new URL('../src/modules/warehouse/warehouse.js', import.meta.url), 'utf8');
  check('page and job prorate from the same month', (page.match(/PRORATE_FROM = '([\d-]+)'/) || [])[1] === PRORATE_FROM);
}
check('refuses to bill a month that is not over', /is not over yet/.test(fn));
check('checks every write returned a row (RLS-style silent failures)', /ins\.data\.length === 1/.test(fn) && /stmt\.data\.length/.test(fn));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
