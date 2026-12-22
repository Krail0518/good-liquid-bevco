// quote-send: emails a saved CRM quote in the one standard format.
//
// POST { quote_number, test?, resend?, cc?, message?, contact_name? }
//
//   - The quote must already be saved in `quotes`. Nothing about its price,
//     layout or recipient can be passed in: the PDF is drawn from the row and
//     it only ever goes to that row's client_email.
//   - test (default TRUE) sends to the owner instead and records nothing.
//   - A live send claims the row first (sent_at is null), so two calls cannot
//     both email the client. The claim is released if the email fails.
//
// Callers: an admin's JWT, or the database (public.gl_send_quote) presenting
// the Vault held cron secret. Portal customers and strangers are refused.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.112.4';
import { PDFDocument, StandardFonts, rgb } from 'https://esm.sh/pdf-lib@1.17.1';
import { jsonResponse, errorResponse, handlePreflight } from '../_shared/cors.ts';
import { requireStaff } from '../_shared/auth.ts';
import { isCronCall } from '../_shared/cron-auth.ts';
import { quoteDoc, quoteHtml, coverText, textToHtml } from '../_shared/quote-doc.mjs';
import { quotePdf } from '../_shared/quote-pdf.mjs';

const URL_ = Deno.env.get('SUPABASE_URL')!;
const KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const OWNER = 'mike@goodliquid.com';
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

Deno.serve(async (req: Request): Promise<Response> => {
  const pre = handlePreflight(req); if (pre) return pre;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);
  if (!(await isCronCall(req))) {
    const a = await requireStaff(req, { role: 'admin' });
    if (!a.ok) return errorResponse(a.error || 'Forbidden', a.status);
  }
  let p: Record<string, unknown>;
  try { p = await req.json(); } catch { return errorResponse('Invalid JSON body', 400); }
  const test = p.test !== false;
  const number = String(p.quote_number || '').trim();
  if (!number) return errorResponse('quote_number required', 400);
  const cc = (Array.isArray(p.cc) ? p.cc : []).map((x) => String(x).trim()).filter(Boolean);
  if (cc.some((x) => !EMAIL.test(x))) return errorResponse('A cc address is not valid', 400);

  const db = createClient(URL_, KEY, { auth: { persistSession: false } });
  const { data: q, error } = await db.from('quotes').select('*').eq('quote_number', number).maybeSingle();
  if (error) return errorResponse('Could not read the quote: ' + error.message, 500);
  if (!q) return errorResponse(`${number} is not saved in the CRM`, 404);

  let doc;
  try { doc = quoteDoc(q, String(p.contact_name || '').trim()); }
  catch (e) { return errorResponse((e as Error).message, 422); }

  if (!test) {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    if (doc.validUntil < today) return errorResponse(`${number} expired on ${doc.validUntil}`, 409);
    if (!EMAIL.test(doc.email)) return errorResponse('The quote has no client email', 422);
    if (!['draft', 'sent'].includes(q.status)) return errorResponse(`${number} is ${q.status}`, 409);
    if ((q.sent_at || q.status === 'sent') && p.resend !== true) return errorResponse(`${number} was already sent`, 409);
  }
  const pdf = await quotePdf(doc, { PDFDocument, StandardFonts, rgb });

  if (!test) {
    let claim = db.from('quotes').update({ sent_at: new Date().toISOString(), sent_to: doc.email, status: 'sent', pdf_html: quoteHtml(doc) }).eq('id', q.id);
    claim = q.sent_at ? claim.eq('sent_at', q.sent_at) : claim.is('sent_at', null);
    const { data: got, error: ce } = await claim.select('id');
    if (ce || !got?.length) return errorResponse('Could not claim the quote to send: ' + (ce?.message || 'it changed'), 409);
  }
  const text = String(p.message || '').trim() || coverText(doc);
  let failure = '', id = null;
  try {
    const r = await fetch(URL_ + '/functions/v1/gmail-send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY, apikey: KEY },
      body: JSON.stringify({
        to: test ? OWNER : doc.email, cc: test ? [] : cc,
        subject: (test ? '[TEST] ' : '') + `Good Liquid Production Quote ${number}, ${doc.client}`,
        text, html: textToHtml(text),
        attachments: [{ filename: `GoodLiquid-${number}.pdf`, contentBase64: base64(pdf), contentType: 'application/pdf' }],
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok !== true) failure = j.error || `gmail-send ${r.status}`; else id = j.id;
  } catch (e) { failure = String(e); }

  if (failure) {
    if (!test) await db.from('quotes').update({ sent_at: q.sent_at, sent_to: q.sent_to, status: q.status, pdf_html: q.pdf_html }).eq('id', q.id).select('id');
    return errorResponse('Email failed: ' + failure, 502);
  }
  return jsonResponse({ ok: true, test, quote_number: number, to: test ? OWNER : doc.email, gmail_id: id });
});
