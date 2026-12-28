// lead-automations — the safety net that keeps leads from slipping.
//
// Runs hourly (pg_cron). Two jobs:
//
//  1) FIRST-RESPONSE SLA WATCHDOG. The site promises a reply within one business
//     day. For every open lead we have NOT yet replied to, once 24 business
//     hours have passed we escalate to Mike over WhatsApp — once per lead
//     (deals.sla_alerted_at), so it nags exactly hard enough.
//
//  2) AUTO FOLLOW-UP DRAFTS (currently OFF, see AUTO_FOLLOWUP_DRAFTS). For every open lead where the ball is on THEM
//     (we emailed last, no reply) past a threshold of quiet days, we have the AI
//     draft a short, tailored follow-up and drop it in the lead_followups queue
//     as 'ready'. Mike approves/sends it with one tap (see lead-action). Drafts
//     never include the booking link: tours are by invitation only, after a
//     prospect is pre-qualified, and Mike sends that link himself.
//
// Leads Mike has snoozed (deals.snoozed_until) or marked handled
// (deals.handled_at), and closed deals, are left alone by both jobs.
//
// AUTH: cron caller (x-cron-secret via isCronCall) or a staff JWT. Same headers
// pattern as gmail-sync, so no config.toml verify_jwt override is needed.
//
// SECRETS: ANTHROPIC_API_KEY, GL_NOTIFY_SECRET (Vault gl_notify_secret).
//
// Deploy: supabase functions deploy lead-automations

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.112.4';
import { jsonResponse, errorResponse, handlePreflight } from '../_shared/cors.ts';
import { requireStaff } from '../_shared/auth.ts';
import { isCronCall } from '../_shared/cron-auth.ts';
import { vaultGet } from '../_shared/gmail-creds.ts';
import { signBooking } from '../_shared/booking-token.ts';

const ANTHROPIC_KEY = Deno.env.get('ANTHROPIC_API_KEY') || '';
// OFF since 2026-12-27, at the owner's request. The drafts were written from the
// lead's name, product and last email snippet only, so they contradicted quotes
// already sent and promised things we do not do (a freight estimate by a date).
// None had been sent since 2026-09-18 and 302 had piled up. Follow-ups are now
// written in the inbox runs, which read the thread, the quote and the CRM.
// Turning this back on refills the queue at up to 20 drafts an hour.
// The first-response SLA watchdog (job 1) does not depend on this flag.
const AUTO_FOLLOWUP_DRAFTS: boolean = false;
const FOLLOWUP_QUIET_DAYS = 4;   // ball on them this long → draft a nudge
const SLA_BUSINESS_HOURS  = 24;  // first reply owed within one business day

const FREE = new Set([
  'gmail.com','googlemail.com','yahoo.com','ymail.com','yahoo.co.uk','hotmail.com',
  'outlook.com','live.com','msn.com','aol.com','icloud.com','me.com','mac.com',
  'proton.me','protonmail.com','gmx.com','zoho.com','mail.com','comcast.net',
  'verizon.net','att.net','sbcglobal.net',
]);
const CLOSED = new Set(['Closed Won', 'Closed Lost']);

function addrsOf(v: string): string[] {
  return String(v || '').toLowerCase().split(/[,;]/).map((s) => s.trim()).filter((s) => s.includes('@'));
}
function domainOf(email: string): string {
  const d = String(email || '').toLowerCase().split('@')[1] || '';
  const c = d.replace(/^www\./, '').trim();
  return (c && c.indexOf('.') > 0 && !FREE.has(c)) ? c : '';
}
function companyToken(co: string): string {
  let t = String(co || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const sfx of ['llc','inc','corp','ltd','company','beverages','beverage','brands','brand','drinks','drink']) {
    if (t.length > sfx.length + 3 && t.endsWith(sfx)) t = t.slice(0, -sfx.length);
  }
  return t.length >= 6 ? t : '';
}

// Whole hours between two instants, counting Mon–Fri only (Mike works odd
// hours, so we count the whole weekday, not a 9–5 window — we just skip
// weekends, which is where "within one business day" actually bites).
function businessHoursBetween(start: Date, end: Date): number {
  if (end <= start) return 0;
  let hrs = 0;
  const cur = new Date(start.getTime());
  // Step hour by hour — cheap at these horizons and dead simple to reason about.
  while (cur < end) {
    const dow = cur.getUTCDay(); // 0 Sun .. 6 Sat
    if (dow !== 0 && dow !== 6) hrs++;
    cur.setUTCHours(cur.getUTCHours() + 1);
  }
  return hrs;
}

interface MailRow { to_email: string; from_email: string | null; direction: string | null; sent_at: string | null; created_at: string | null; template_name?: string | null }

// The automatic sales-deck email (quote-decks, template 'sales_deck') goes to
// every website lead within seconds of their request. It is not a reply from
// Mike — it promises one "within one business day" — so it must not count as
// our first response, or it would backfill first_response_at and silence the
// SLA watchdog for exactly the leads it is meant to protect.
const AUTOMATED_TEMPLATES = new Set(['sales_deck']);

// For a lead, the last time they wrote to us and the last time we wrote to them,
// matching by any of the lead's addresses OR their company domain OR a
// distinctive company-name token — the same net the pipeline view uses.
function contactTimes(mail: MailRow[], emails: string[], co: string): { lastIn: number; lastOut: number; firstOut: number } {
  const doms = new Set(emails.map(domainOf).filter(Boolean));
  const tok = companyToken(co);
  let lastIn = 0, lastOut = 0, firstOut = 0;
  for (const m of mail) {
    if (m.template_name && AUTOMATED_TEMPLATES.has(m.template_name)) continue;
    const t = Date.parse(String(m.sent_at || m.created_at || '')) || 0;
    if (!t) continue;
    const inbound = m.direction === 'inbound';
    const other = String((inbound ? m.from_email : m.to_email) || '').toLowerCase();
    if (!other) continue;
    const oDom = domainOf(other);
    const match = emails.some((e) => other.includes(e))
      || (oDom && doms.has(oDom))
      || (tok && oDom && oDom.indexOf(tok) >= 0);
    if (!match) continue;
    if (inbound) { if (t > lastIn) lastIn = t; }
    else { if (t > lastOut) lastOut = t; if (!firstOut || t < firstOut) firstOut = t; }
  }
  return { lastIn, lastOut, firstOut };
}

async function draftFollowup(ctx: { name: string; co: string; product: string; lastInboundHint: string; days: number }): Promise<{ subject: string; body: string } | null> {
  if (!ANTHROPIC_KEY) return null;
  const sys = `You write brief, warm follow-up emails for Good Liquid Bev Co, a beverage co-packer. The prospect went quiet after we last wrote. Write a SHORT nudge (3–5 sentences), friendly and low-pressure, that references their project and asks if they'd like to keep moving. Do NOT invent pricing or specifics. Never include a scheduling or booking link, and never offer a facility tour.
Return STRICT JSON, no prose, no code fences: {"subject": "...", "body": "..."} — body is plain text with real newlines, signed "— Mike, Good Liquid Bev Co".`;
  const user = [
    `Prospect: ${ctx.name || '(unknown)'}${ctx.co ? ' at ' + ctx.co : ''}`,
    ctx.product ? `Interested in: ${ctx.product}` : '',
    `It has been about ${ctx.days} days since we last emailed them with no reply.`,
    ctx.lastInboundHint ? `Their last message to us mentioned: "${ctx.lastInboundHint.slice(0, 300)}"` : '',
  ].filter(Boolean).join('\n');
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 500, system: sys, messages: [{ role: 'user', content: user }] }),
    });
    if (!r.ok) { console.error('[lead-automations] anthropic', r.status, await r.text().catch(() => '')); return null; }
    const data = await r.json().catch(() => ({}));
    let txt = String(data?.content?.[0]?.text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
    if (a < 0 || b < 0) return null;
    const o = JSON.parse(txt.slice(a, b + 1));
    if (!o.body) return null;
    return { subject: String(o.subject || 'Following up').slice(0, 200), body: String(o.body).slice(0, 4000) };
  } catch (e) { console.error('[lead-automations] draft error', e); return null; }
}

Deno.serve(async (req: Request): Promise<Response> => {
  const pre = handlePreflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  if (!(await isCronCall(req))) {
    const auth = await requireStaff(req);
    if (!auth.ok) return errorResponse(auth.error || 'Forbidden', auth.status);
  }

  const supa = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const now = new Date();
  const nowMs = now.getTime();

  // Open leads + recent mail (one pass, matched in memory).
  const { data: deals } = await supa.from('deals')
    .select('id, name, client_name, email, product_type, stage, created_at, first_response_at, sla_alerted_at, snoozed_until, handled_at')
    .not('stage', 'in', `(${[...CLOSED].map((s) => `"${s}"`).join(',')})`) as { data: any[] };
  const openDeals = (deals || []);

  // ORDER BY IS LOAD-BEARING, NOT COSMETIC.
  //
  // This read decides whether the ball is on the lead and how long they have
  // been quiet, which is the whole basis for drafting a nudge. It had no order
  // and a row cap, so it received an ARBITRARY slice of email_log — and
  // PostgREST caps the response below the .limit() we ask for anyway. Once the
  // table passed the cap the slice stopped including the newest rows, so a
  // lead emailed twenty minutes ago looked untouched since their previous
  // contact and got drafted again.
  //
  // That is exactly what happened on 2026-09-10: two leads emailed at 22:36
  // were re-drafted at 23:00, with reasons of 29 and 31 days — measured from
  // their AUGUST contact, which was the most recent one the slice contained.
  //
  // Newest first means the rows that matter are always inside whatever the
  // server returns. The cap then only ever costs us ancient history, which
  // this function does not use.
  const sinceIso = new Date(nowMs - 150 * 864e5).toISOString();
  const mailRes = await supa.from('email_log')
    .select('to_email, from_email, direction, sent_at, created_at, body_preview, template_name')
    .gte('sent_at', sinceIso)
    .order('sent_at', { ascending: false })
    .limit(5000);
  if (mailRes.error) {
    // Same reasoning as the pending-draft read below: an unreadable mail
    // history means every lead looks quiet, which is the one state that makes
    // this function write to people. Refuse to draft rather than guess.
    console.error('[lead-automations] cannot read email_log, skipping drafts:', mailRes.error.message);
  }
  const mailReadable = !mailRes.error;
  const mail: MailRow[] = (mailRes.data || []) as MailRow[];
  const bodyByKey = new Map<string, string>(); // latest inbound snippet per lead (for the draft hint)

  const slaOverdue: string[] = [];
  const firstResponseFixes: { id: string; at: string }[] = [];
  const followupCandidates: { deal: any; days: number; emails: string[]; hint: string }[] = [];

  // Existing pending follow-ups, so we don't stack duplicates.
  //
  // CHECK THE ERROR. This read used to discard it, and `data` is null on
  // failure, so a failed lookup was indistinguishable from an empty queue and
  // the run drafted the entire list a second time. It worked on roughly 700
  // hourly runs and failed on two (2026-09-08 21:00, 2026-09-10 02:00), which
  // stacked three drafts per lead and put duplicate emails in front of eight
  // real prospects. Rule 4 in CLAUDE.md, in the read direction: not seeing a
  // row is not the same as there being no row.
  //
  // When we cannot see the queue we skip the drafting job entirely. Missing a
  // nudge for an hour costs nothing; sending a lead the same email twice costs
  // credibility we do not get back. The SLA watchdog above is unaffected and
  // still runs.
  const existingF = await supa.from('lead_followups').select('deal_id, to_email').eq('status', 'ready');
  if (existingF.error) {
    console.error('[lead-automations] cannot read pending follow-ups, skipping drafts:', existingF.error.message);
  }
  const queueReadable = !existingF.error;

  // Addresses we have nudged inside the quiet window, read from our OWN send
  // log rather than from email_log. A second, independent source: if the mail
  // history is incomplete for any reason, this still knows we wrote to them.
  const cooldownSince = new Date(nowMs - FOLLOWUP_QUIET_DAYS * 864e5).toISOString();
  const recentSent = await supa.from('lead_followups')
    .select('to_email').eq('status', 'sent').gte('sent_at', cooldownSince);
  if (recentSent.error) {
    console.error('[lead-automations] cannot read recent sends:', recentSent.error.message);
  }
  const cooldownReadable = !recentSent.error;
  const nudgedRecently = new Set(
    (recentSent.data || []).map((r: any) => String(r.to_email || '').toLowerCase()).filter(Boolean),
  );
  const haveReady = new Set((existingF.data || []).map((r: any) => r.deal_id).filter(Boolean));
  // Also key on the address. One contact can hold two open deals, and the
  // recipient experiences the address, not the deal id.
  const haveReadyEmail = new Set(
    (existingF.data || []).map((r: any) => String(r.to_email || '').toLowerCase()).filter(Boolean),
  );

  for (const d of openDeals) {
    if (d.handled_at) continue;
    if (d.snoozed_until && Date.parse(d.snoozed_until) > nowMs) continue;
    const emails = addrsOf(d.email || '');
    if (!emails.length) continue;
    const { lastIn, lastOut, firstOut } = contactTimes(mail, emails, d.client_name || d.name || '');

    // Backfill first_response_at when we can see we already replied.
    if (firstOut && !d.first_response_at) firstResponseFixes.push({ id: d.id, at: new Date(firstOut).toISOString() });

    // (1) SLA: no reply from us yet, 24 business hours elapsed, not yet alerted.
    if (!firstOut && !d.sla_alerted_at && d.created_at) {
      const bh = businessHoursBetween(new Date(d.created_at), now);
      if (bh >= SLA_BUSINESS_HOURS) {
        const waited = Math.round((nowMs - Date.parse(d.created_at)) / 36e5);
        slaOverdue.push(`${d.client_name || d.name || 'Lead'} (${emails[0]}) — waiting ${waited}h`);
        firstResponseFixes.push({ id: '__sla__' + d.id, at: now.toISOString() }); // sentinel handled below
      }
    }

    // (2) Follow-up: ball on them, quiet past threshold, nothing queued yet.
    const ballOnThem = lastOut && (!lastIn || lastOut > lastIn);
    const alreadyQueued = haveReady.has(d.id) || emails.some((e) => haveReadyEmail.has(e));
    const inCooldown = emails.some((e) => nudgedRecently.has(e));
    if (AUTO_FOLLOWUP_DRAFTS && queueReadable && mailReadable && cooldownReadable && ballOnThem && !alreadyQueued && !inCooldown) {
      const days = Math.floor((nowMs - lastOut) / 864e5);
      if (days >= FOLLOWUP_QUIET_DAYS) {
        // most recent inbound body as a hint
        let hint = '';
        let hintT = 0;
        for (const m of mail) {
          if (m.direction !== 'inbound') continue;
          const other = String(m.from_email || '').toLowerCase();
          if (!emails.some((e) => other.includes(e)) && !(domainOf(other) && emails.map(domainOf).includes(domainOf(other)))) continue;
          const t = Date.parse(String(m.sent_at || m.created_at || '')) || 0;
          if (t > hintT) { hintT = t; hint = String((m as any).body_preview || ''); }
        }
        followupCandidates.push({ deal: d, days, emails, hint });
      }
    }
  }

  // Apply first_response_at backfills + SLA stamps.
  for (const f of firstResponseFixes) {
    if (f.id.startsWith('__sla__')) {
      await supa.from('deals').update({ sla_alerted_at: f.at }).eq('id', f.id.slice(7));
    } else {
      await supa.from('deals').update({ first_response_at: f.at }).eq('id', f.id).is('first_response_at', null);
    }
  }

  // Generate follow-up drafts (cap per run so one cron tick can't fan out huge).
  //
  // Two deals can share a contact address, and both would pass the pre-loop
  // check because neither was queued when it ran. drafting keeps track within
  // the run so the second one is skipped before we spend a model call on it.
  const drafting = new Set<string>();
  let drafted = 0;
  let refusedDuplicate = 0;
  for (const c of followupCandidates.slice(0, 20)) {
    const addr = String(c.emails[0] || '').toLowerCase();
    if (addr && drafting.has(addr)) continue;
    if (addr) drafting.add(addr);
    const draft = await draftFollowup({
      name: c.deal.name || '', co: c.deal.client_name || '', product: c.deal.product_type || '',
      lastInboundHint: c.hint, days: c.days,
    });
    if (!draft) continue;
    const ins = await supa.from('lead_followups').insert([{
      deal_id: c.deal.id,
      to_email: c.emails[0],
      to_name: c.deal.name || c.deal.client_name || '',
      subject: draft.subject,
      body: draft.body,
      reason: `No reply in ${c.days} days`,
      status: 'ready',
    }]).select('id');
    if (!ins.error) { drafted++; continue; }
    // 23505 is the partial unique index doing its job: this lead already has a
    // draft waiting. Expected, not an incident — but counted, because a run
    // that hits it means the in-code guard above missed something.
    if (ins.error.code === '23505') { refusedDuplicate++; continue; }
    console.error('[lead-automations] draft insert failed:', ins.error.message);
  }
  if (refusedDuplicate) {
    console.warn(`[lead-automations] ${refusedDuplicate} duplicate draft(s) refused by the unique index`);
  }

  // Notify Mike (WhatsApp + email) via notify-deal.
  const notifySecret = (await vaultGet('gl_notify_secret')) || Deno.env.get('GL_NOTIFY_SECRET') || '';
  const supaUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  async function notify(event: string, data: Record<string, string>) {
    if (!notifySecret || !supaUrl || !serviceKey) return;
    try {
      await fetch(`${supaUrl}/functions/v1/notify-deal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${serviceKey}` },
        body: JSON.stringify({ event, secret: notifySecret, data }),
      });
    } catch { /* fire and forget */ }
  }

  if (slaOverdue.length) {
    await notify('lead_sla_overdue', { count: String(slaOverdue.length), summary: slaOverdue.slice(0, 8).join('\n') });
  }
  if (drafted > 0) {
    // One capability link to review + send all ready drafts from the phone.
    // Time-bound: the token signs a 7-day expiry so a leaked link isn't a
    // standing credential over all future follow-ups. A fresh link goes out
    // with each new batch of drafts.
    let reviewUrl = '';
    try {
      const exp = Date.now() + 7 * 24 * 60 * 60 * 1000;
      const tok = await signBooking(`followups-review:${exp}`);
      reviewUrl = `${supaUrl}/functions/v1/lead-action?review=all&exp=${exp}&t=${tok}`;
    } catch { /* link optional */ }
    await notify('followups_ready', { count: String(drafted), review_url: reviewUrl });
  }

  return jsonResponse({
    ok: true,
    sla_overdue: slaOverdue.length,
    followups_enabled: AUTO_FOLLOWUP_DRAFTS,
    followups_drafted: drafted,
    followups_refused_duplicate: refusedDuplicate,
    followups_skipped_queue_unreadable: !queueReadable,
    followups_skipped_mail_unreadable: !mailReadable,
    followups_skipped_cooldown_unreadable: !cooldownReadable,
    open_leads: openDeals.length,
  });
});
