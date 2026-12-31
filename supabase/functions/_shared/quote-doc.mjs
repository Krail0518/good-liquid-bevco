/*
 * quote-doc.mjs: the one standard Good Liquid quote, as plain data.
 *
 * Turns a saved `quotes` row into the groups, totals, terms and cover email
 * that quote-pdf.mjs draws and quote-send emails. Pure ESM with no runtime
 * APIs, so Deno and the Node tests import the same file.
 *
 * STANDARD_TERMS must match CANNING_TERMS in
 * src/modules/quotes/quote-builder.js. tests/quote-send.test.mjs checks that.
 */
export const VALID_DAYS = 7;

export const STANDARD_TERMS = [
  ['Shipping', 'Shipping on cans, ends, case trays and PakTechs is not included. Shipping rates fluctuate, so the cost is set once the materials are ordered and is added to your invoice.'],
  ['Deposit', 'A 50 percent production deposit is due to move forward and is non refundable. The balance is paid in full before product leaves our facility.'],
  ['Ingredients', 'Ingredient costs are not included and will be provided after we review your formula.'],
  ['Batching Fee', 'Standard batching covers one liquid and two powders, and does not include botanicals. Anything more has a batching fee, which we quote after we verify your formula.'],
  ['Mixed Stock Keeping Units', 'Stock Keeping Units may be combined to reach a volume pricing tier.'],
  ['Changeover Fee', 'A $125 changeover fee applies per product changeover, depending on the products being run.'],
  ['Materials', 'Only the materials listed above are included.'],
  ['Pricing', 'Pricing is subject to change based on specific formulation requirements.'],
];

// The same list as CANNING_INCLUSIONS in quote-builder.js. The packing line is
// added by canningInclusions, because it depends on what is on the quote.
export const CANNING_INCLUSIONS = [
  'Production labor and line supervision',
  'Standard batching (one liquid and two powders)',
  'Can filling and seaming',
  'Palletizing and stretch wrapping (labor)',
  'Standard CIP, sanitation, and changeovers',
  'Routine quality checks and normal utilities',
];

export const PAKTECH_INCLUSION = 'PakTech application and packing';
export const TRAY_INCLUSION = 'Packing cans into case trays';

/** Never lists PakTechs unless they are priced. Options that pack differently list both. */
export function canningInclusions(groups) {
  const packing = groups.map((g) => {
    const words = g.items.filter((l) => l.qty > 0).map((l) => l.desc).join('\n');
    return /pak ?tech|quad ?pak|6 ?pak\b/i.test(words) ? PAKTECH_INCLUSION : /\btrays?\b/i.test(words) ? TRAY_INCLUSION : '';
  }).filter(Boolean);
  return [...CANNING_INCLUSIONS.slice(0, 3), ...new Set(packing), ...CANNING_INCLUSIONS.slice(3)];
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const cents = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
export const usd = (n) => (n < 0 ? '-$' : '$') + Math.abs(num(n)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const rate = (n) => (n < 0 ? '-$' : '$') + Math.abs(num(n)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
export const qty = (n) => num(n).toLocaleString('en-US');

export function addDays(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function longDate(iso) {
  return new Date(iso + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

const FORMATS = { '12oz-sleek': '12oz Sleek', '12oz-standard': '12oz Standard', '16oz-standard': '16oz Standard', '750ml-bottle': '750ml Bottle' };
export const formatLabel = (f) => FORMATS[f] || String(f || '');

function lineItems(lines) {
  return (lines || []).filter((l) => String(l.desc || '').trim()).map((l) => {
    const q = num(l.qty), r = num(l.rate);
    return { desc: String(l.desc).trim(), qty: q, unit: String(l.unit || ''), rate: r, total: cents(q * r) };
  });
}
const sum = (items) => cents(items.reduce((a, l) => a + l.total, 0));

/** Build the document. Throws with a plain reason when a quote is not sendable. */
export function quoteDoc(q, contactName = '') {
  const sections = Array.isArray(q.sections) ? q.sections : [];
  if (sections.some((s) => (s.tiers || []).some((t) => 'fillPerCan' in t || 'ratePerBtl' in t || 'laborPerKeg' in t))) {
    throw new Error('This quote was priced in the quote builder. Send it with the builder\'s own Save + Email Quote button.');
  }
  const extra = lineItems(q.custom_lines);
  // Sections that name a scenario are alternatives; otherwise they are parts of one job.
  const options = sections.length > 1 && sections.every((s) => s.scenario);
  let groups = sections.map((s) => ({ label: options ? String(s.scenario).replace(/^[A-Z]:\s*/, '') : formatLabel(s.format), items: lineItems(s.lines) })).filter((g) => g.items.length);
  if (options) {
    groups = groups.map((g, i) => {
      const items = g.items.concat(extra);
      return { label: `Option ${i + 1}: ${g.label}`, items, totalLabel: `Option ${i + 1} Total`, total: sum(items) };
    });
  } else {
    const items = groups.flatMap((g) => g.items).concat(extra);
    groups = items.length ? [{ label: '', items, totalLabel: 'Quote Total', total: sum(items) }] : [];
  }
  if (!groups.length) throw new Error('This quote has no line items.');
  if (Math.abs(groups[0].total - num(q.total)) >= 0.01) {
    throw new Error(`The line items add up to ${usd(groups[0].total)} but the quote is saved as ${usd(q.total)}.`);
  }
  const days = num(q.valid_days);
  if (days < 1 || days > VALID_DAYS) throw new Error(`Quotes are good for ${VALID_DAYS} days at most. This one is set to ${days}.`);

  const terms = STANDARD_TERMS.map((t) => t.slice());
  return {
    number: q.quote_number, client: q.client_name || '', email: q.client_email || '', contact: contactName,
    date: q.quote_date, validUntil: addDays(q.quote_date, days),
    formats: [...new Set(sections.map((s) => formatLabel(s.format)).filter(Boolean))].join(', ') || formatLabel(q.package_format),
    options, groups,
    inclusions: (q.product_type || 'canning') === 'canning' ? canningInclusions(groups) : (q.inclusions || []).map(String),
    terms,
  };
}

export function coverText(doc) {
  const price = doc.options
    ? doc.groups.map((g) => `${g.label}, ${usd(g.total)}`).join('\n')
    : `The total is ${usd(doc.groups[0].total)}.`;
  return [
    `Hi ${(doc.contact || '').split(' ')[0] || doc.client || 'there'},`,
    `Your production quote, ${doc.number}, is attached. ${doc.options ? 'It covers these options:' : price}`,
    ...(doc.options ? [price] : []),
    `The quote is good through ${longDate(doc.validUntil)}. Shipping on materials is not included. That cost is set once the materials are ordered and is added to your invoice.`,
    'Standard batching covers one liquid and two powders, and does not include botanicals. Anything more has a batching fee, which we quote after we verify your formula.',
    'To move forward, reply to this email to approve the quote.',
    'Mike Krail\nGood Liquid Bev Co',
  ].join('\n\n');
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function textToHtml(text) {
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#222222">' +
    text.split(/\n\n+/).map((p) => '<p>' + p.split('\n').map(esc).join('<br>') + '</p>').join('') + '</div>';
}

/** Saved to quotes.pdf_html so the CRM's PDF button shows the same standard page. */
export function quoteHtml(doc) {
  const site = 'https://goodliquidbevco.com';
  const box = 'margin-top:24px;padding:14px 18px;background:#eaf1fe;border:1px solid #2563eb;border-radius:8px;font-size:13px;line-height:1.6';
  const head = 'font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#2563eb;margin-bottom:8px;font-weight:700';
  const group = 'font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:#2563eb;font-weight:700;background:#eaf1fe;padding:10px 16px';
  const tables = doc.groups.map((g) => '<table><thead><tr><th>Description</th><th style="text-align:center">Qty</th><th style="text-align:right">Unit Price</th><th style="text-align:right">Amount</th></tr></thead><tbody>' +
    (g.label ? `<tr><td colspan="4" style="${group}">${esc(g.label)}</td></tr>` : '') +
    g.items.map((l) => `<tr><td>${esc(l.desc)}</td><td style="text-align:center">${qty(l.qty)}</td><td style="text-align:right">${rate(l.rate)}${l.unit ? `<span style="font-size:10px;color:#888;margin-left:4px">/${esc(l.unit)}</span>` : ''}</td><td style="text-align:right;font-weight:700">${usd(l.total)}</td></tr>`).join('') +
    `<tr class="total-row"><td colspan="3">${esc(g.totalLabel)}</td><td style="text-align:right">${usd(g.total)}</td></tr></tbody></table>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${esc(doc.number)}, Good Liquid Bev Co</title><link rel="stylesheet" href="${site}/gl-print-invoice-pdf.css"><link rel="stylesheet" href="${site}/gl-print-quote-colors.css"></head><body>` +
    '<div class="header"><div><div class="brand">GOOD LIQUID BEV CO</div><div class="brand-sub">2011 51st Ave E, Unit 100 · Palmetto, FL 34221</div><div class="brand-sub">Mike@GoodLiquid.com · (803) 493-5065</div></div>' +
    `<div><div class="inv-title">QUOTE</div><div class="inv-num">${esc(doc.number)}</div></div></div>` +
    `<div class="meta"><div class="meta-box"><h4>Prepared For</h4><p><strong>${esc(doc.client)}</strong>` +
    (doc.contact ? `<br><span style="color:#666;font-size:12px">Attn: ${esc(doc.contact)}</span>` : '') +
    (doc.email ? `<br><span style="color:#666;font-size:12px">${esc(doc.email)}</span>` : '') +
    `</p></div><div class="meta-box" style="text-align:right"><h4>Quote Details</h4><p>Date: ${esc(doc.date)}<br>Valid until: ${esc(longDate(doc.validUntil))}<br>Format: ${esc(doc.formats)}</p></div></div>` +
    tables + '<div style="font-size:11px;color:#999;margin-top:-12px">All amounts USD.</div>' +
    (doc.inclusions.length ? `<div style="${box}"><div style="${head}">What's Included</div>${doc.inclusions.map((s) => `<div style="padding:3px 0"><span style="color:#2563eb;font-weight:700;margin-right:8px">&#10003;</span>${esc(s)}</div>`).join('')}</div>` : '') +
    `<div style="${box}"><div style="${head}">Terms &amp; Notes</div>${doc.terms.map(([a, b]) => `<p style="margin:0 0 6px"><b>${esc(a)}:</b> ${esc(b)}</p>`).join('')}</div>` +
    '<div class="footer">Questions? Mike Krail, Sales &amp; Strategy · Mike@GoodLiquid.com · (803) 493-5065 · goodliquidbevco.com</div></body></html>';
}
