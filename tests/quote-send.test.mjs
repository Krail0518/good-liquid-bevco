// quote-send: the standard quote is one layout, one set of terms, right sums.
//   node tests/quote-send.test.mjs
import fs from 'node:fs';
import { quoteDoc, quoteHtml, coverText, STANDARD_TERMS, CANNING_INCLUSIONS } from '../supabase/functions/_shared/quote-doc.mjs';
let bad = 0;
const check = (n, ok, d = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}: ${n}${ok ? '' : ' ' + d}`); if (!ok) bad++; };
const throws = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
const line = (desc, qty, unit, rate) => ({ desc, qty, unit, rate });
export const row = (o = {}) => ({
  quote_number: 'GLQ-209901-001', client_name: 'Sample <Brand>', client_email: 'client@example.com', quote_date: '2099-01-01', valid_days: 7, total: 3786, status: 'draft',
  sections: [{ format: '12oz-sleek', lines: [line('Canning, 12 oz sleek', 7200, 'can', 0.48), line('12 count case trays (shipping not included)', 600, 'tray', 0.55)] }],
  custom_lines: [], inclusions: ['Can filling and seaming'], ...o });
const d = quoteDoc(row(), 'Sam');
check('sums the lines', d.groups[0].total === 3786);
check('good for 7 days', d.validUntil === '2099-01-08');
check('refuses more than 7 days', /7 days/.test(throws(() => quoteDoc(row({ valid_days: 30 })))));
check('refuses a total that does not add up', /add up/.test(throws(() => quoteDoc(row({ total: 1 })))));
check('refuses an empty quote', /no line items/.test(throws(() => quoteDoc(row({ sections: [] })))));
check('refuses builder tiers', /builder/.test(throws(() => quoteDoc(row({ sections: [{ tiers: [{ cases: 300, fillPerCan: 0.48 }] }] })))));
const s = row().sections[0];
const o = quoteDoc(row({ sections: [{ ...s, scenario: 'A: one' }, { ...s, scenario: 'B: two' }] }));
check('scenarios are separate options', o.groups.length === 2 && o.groups[1].label === 'Option 2: two');
check('client text is escaped', quoteHtml(d).includes('Sample &lt;Brand&gt;') && !quoteHtml(d).includes('<Brand>'));
check('no dashes used as connectors in the cover email', !/[\u2013\u2014]| - /.test(coverText(d)));
const builder = fs.readFileSync(new URL('../src/modules/quotes/quote-builder.js', import.meta.url), 'utf8');
check('builder and sender carry the same terms', STANDARD_TERMS.every(([a, b]) => builder.includes(`<b>${a}:</b> ${b}`)));
check('builder and sender carry the same inclusions', CANNING_INCLUSIONS.every((x) => builder.includes(`'${x}'`)));
check('builder defaults to 7 days', /gl-qb-valid" type="number"[^>]*value="7"/.test(builder.replace(/'\+INP\+'/g, '')));
const pdfSrc = fs.readFileSync(new URL('../supabase/functions/_shared/quote-pdf.mjs', import.meta.url), 'utf8');
const docSrc = fs.readFileSync(new URL('../supabase/functions/_shared/quote-doc.mjs', import.meta.url), 'utf8');
check('house blue, no green, in every quote output', [pdfSrc, docSrc, builder].every((x) => !/0F6E56|f4fbf9/i.test(x) && /2563eb/.test(x) && /eaf1fe/.test(x)) && [docSrc, builder].every((x) => /gl-print-invoice-pdf\.css.*[\s\S]{0,80}gl-print-quote-colors\.css/.test(x)));
const fn = fs.readFileSync(new URL('../supabase/functions/quote-send/index.ts', import.meta.url), 'utf8');
check('admin or database caller only', /isCronCall\(req\)/.test(fn) && /role: 'admin'/.test(fn));
check('test send is the default', /p\.test !== false/.test(fn));
if (bad) { console.log(`${bad} failed`); process.exit(1); } console.log('quote-send: all passed');
