/*
 * gmail-drafts.mjs — an unsent draft is not an email.
 *
 * WHY THIS EXISTS
 * Gmail's messages.list returns drafts alongside real mail unless told not to.
 * gmail-sync never told it, so every reply waiting in Mike's Drafts folder was
 * stored in email_log as an outbound email with status 'delivered'. Sending a
 * draft (or editing it) gives it a NEW message id, so the same reply was then
 * stored again. Anything reading email_log for "have we answered this lead?"
 * (Needs Attention, the SLA watchdog, follow-up drafting) took the draft for a
 * reply.
 *
 * Plain ESM, no imports, no I/O: Deno (gmail-sync) and Node
 * (tests/gmail-drafts.test.mjs) load the same file.
 */

// Added to every gmail-sync search so drafts are not listed at all.
export const NO_DRAFTS = '-in:drafts';

// Second check on the message itself: Gmail labels every unsent draft DRAFT.
// `msg` is a Gmail API message resource.
export function isDraft(msg) {
  return !!msg && Array.isArray(msg.labelIds) && msg.labelIds.includes('DRAFT');
}

// What to do with a synced outbound row already in email_log, given what Gmail
// says about its message id now. httpStatus is the messages.get status.
//   'draft' still an unsent draft
//   'gone'  Gmail no longer has the id: a draft that was since sent, edited or
//           discarded, or a message deleted forever
//   'keep'  a real message, or Gmail could not answer (never act on an error)
export function classifyStored(httpStatus, msg) {
  if (httpStatus === 404) return 'gone';
  if (httpStatus !== 200) return 'keep';
  return isDraft(msg) ? 'draft' : 'keep';
}
