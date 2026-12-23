/*
 * quote-pdf.mjs: draws the standard quote page with pdf-lib. Same layout as
 * generateQuoteHTML in quote-builder.js and gl-print-invoice-pdf.css, in the
 * house colors of gl-print-quote-colors.css (navy, blue, pale blue). The
 * pdf-lib module is passed in so Deno and Node can each supply their own.
 */
import { usd, rate, qty, longDate } from './quote-doc.mjs';

const clean = (s) => String(s ?? '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014\u2212]/g, '-').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '');

export async function quotePdf(doc, { PDFDocument, StandardFonts, rgb }) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Quote ${doc.number}`); pdf.setAuthor('Good Liquid Bev Co');
  const F = await pdf.embedFont(StandardFonts.Helvetica), B = await pdf.embedFont(StandardFonts.HelveticaBold);
  const c = (h) => rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255);
  const NAVY = c('0f172a'), BLUE = c('2563eb'), INK = c('1a1a1a'), GREY = c('666666'), LIGHT = c('888888'), RULE = c('e5e5e5'), PALE = c('eaf1fe'), WHITE = c('ffffff');
  const W = 612, H = 792, L = 48, R = W - 48, BOTTOM = 56;
  let page, y;
  const add = () => { page = pdf.addPage([W, H]); y = H - 48; };
  const need = (h) => { if (y - h < BOTTOM) { add(); return true; } return false; };
  const text = (s, x, yy, size = 10, font = F, color = INK) => page.drawText(clean(s), { x, y: yy, size, font, color });
  const right = (s, x, yy, size = 10, font = F, color = INK) => text(s, x - font.widthOfTextAtSize(clean(s), size), yy, size, font, color);
  const wrap = (s, width, size = 10, font = F) => {
    const out = []; let cur = '';
    for (const w of clean(s).split(/\s+/)) {
      const t = cur ? cur + ' ' + w : w;
      if (cur && font.widthOfTextAtSize(t, size) > width) { out.push(cur); cur = w; } else cur = t;
    }
    if (cur) out.push(cur);
    return out;
  };

  add();
  text('GOOD LIQUID BEV CO', L, y - 14, 18, B, NAVY);
  text('2011 51st Ave E, Unit 100 \u00B7 Palmetto, FL 34221', L, y - 28, 8.5, F, GREY);
  text('Mike@GoodLiquid.com \u00B7 (803) 493-5065', L, y - 40, 8.5, F, GREY);
  right('QUOTE', R, y - 16, 22, B); right(doc.number, R, y - 34, 11, B, BLUE);
  y -= 54; page.drawRectangle({ x: L, y, width: R - L, height: 2.2, color: NAVY }); y -= 24;

  text('PREPARED FOR', L, y, 7.5, F, LIGHT); right('QUOTE DETAILS', R, y, 7.5, F, LIGHT);
  let ly = y - 16, ry = y - 16;
  for (const s of wrap(doc.client, 250, 11, B)) { text(s, L, ly, 11, B); ly -= 14; }
  if (doc.contact) { text('Attn: ' + doc.contact, L, ly, 9, F, GREY); ly -= 13; }
  if (doc.email) { text(doc.email, L, ly, 9, F, GREY); ly -= 13; }
  for (const s of ['Date: ' + longDate(doc.date), 'Valid until: ' + longDate(doc.validUntil), 'Format: ' + doc.formats]) { right(s, R, ry, 10); ry -= 14; }
  y = Math.min(ly, ry) - 12;

  const QX = 352, UX = 474, AX = R - 10, DW = 262;
  const header = () => {
    page.drawRectangle({ x: L, y: y - 24, width: R - L, height: 24, color: NAVY });
    text('Description', L + 10, y - 16, 9, B, WHITE); right('Qty', QX, y - 16, 9, B, WHITE);
    right('Unit Price', UX, y - 16, 9, B, WHITE); right('Amount', AX, y - 16, 9, B, WHITE); y -= 24;
  };
  for (const g of doc.groups) {
    need(90); header();
    if (g.label) {
      page.drawRectangle({ x: L, y: y - 22, width: R - L, height: 22, color: PALE });
      text(g.label.toUpperCase(), L + 10, y - 15, 8.5, B, BLUE); y -= 22;
    }
    for (const l of g.items) {
      const d = wrap(l.desc, DW, 10), h = d.length * 13 + 10;
      if (need(h)) header();
      d.forEach((s, i) => text(s, L + 10, y - 15 - i * 13, 10));
      right(qty(l.qty), QX, y - 15, 10);
      const u = l.unit ? ' /' + l.unit : '', uw = F.widthOfTextAtSize(clean(u), 7.5);
      if (u) right(u, UX, y - 15, 7.5, F, LIGHT);
      right(rate(l.rate), UX - uw, y - 15, 10); right(usd(l.total), AX, y - 15, 10, B);
      y -= h; page.drawRectangle({ x: L, y, width: R - L, height: 0.6, color: RULE });
    }
    need(34); text(g.totalLabel, L + 10, y - 22, 13, B, BLUE); right(usd(g.total), AX, y - 22, 13, B, BLUE); y -= 42;
  }
  text('All amounts USD.', L, y, 8, F, LIGHT); y -= 18;

  // Boxes are drawn whole; one that does not fit starts a new page.
  const box = (title, rows, check) => {
    const x = L + 14, tx = check ? x + 14 : x, width = R - 14 - tx;
    const laid = rows.map(([b, s]) => {
      const lines = wrap((b ? b + ': ' : '') + s, width - 4, 9.5);
      return { b: b ? b + ':' : '', lines };
    });
    const h = 32 + laid.reduce((a, r) => a + r.lines.length * 12 + 1, 0) + 6;
    need(h);
    page.drawRectangle({ x: L, y: y - h, width: R - L, height: h, color: PALE, borderColor: BLUE, borderWidth: 0.8 });
    text(title.toUpperCase(), x, y - 18, 8, B, BLUE);
    let yy = y - 34;
    for (const r of laid) {
      if (check) {
        page.drawLine({ start: { x, y: yy + 3 }, end: { x: x + 3, y: yy }, thickness: 1.4, color: BLUE });
        page.drawLine({ start: { x: x + 3, y: yy }, end: { x: x + 8, y: yy + 7 }, thickness: 1.4, color: BLUE });
      }
      r.lines.forEach((s, i) => {
        if (i === 0 && r.b) { text(r.b, tx, yy, 9.5, B); text(s.slice(clean(r.b).length).trimStart(), tx + B.widthOfTextAtSize(clean(r.b) + ' ', 9.5), yy, 9.5); }
        else text(s, tx, yy, 9.5);
        yy -= 12;
      });
      yy -= 1;
    }
    y -= h + 14;
  };
  if (doc.inclusions.length) box("What's Included", doc.inclusions.map((s) => ['', s]), true);
  box('Terms & Notes', doc.terms, false);

  const pages = pdf.getPages(), foot = 'Questions? Mike Krail, Sales & Strategy \u00B7 Mike@GoodLiquid.com \u00B7 (803) 493-5065 \u00B7 goodliquidbevco.com';
  pages.forEach((p, i) => {
    const s = clean(pages.length > 1 ? `${foot} \u00B7 Page ${i + 1} of ${pages.length}` : foot);
    p.drawText(s, { x: (W - F.widthOfTextAtSize(s, 7.5)) / 2, y: 32, size: 7.5, font: F, color: LIGHT });
  });
  return await pdf.save();
}
