/*
 * gmail-drafts.test.mjs — gmail-sync must never log an unsent draft as a
 * delivered email. Covers the rules, and checks that gmail-sync applies them.
 *
 * Run:  node tests/gmail-drafts.test.mjs
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { NO_DRAFTS, classifyStored, isDraft } from '../supabase/functions/_shared/gmail-drafts.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const ok = (name, cond, detail) => {
  if (cond) console.log('  PASS  ' + name);
  else { console.log('  FAIL  ' + name + (detail ? '\n          ' + detail : '')); failures++; }
};

ok('a message labelled DRAFT is a draft', isDraft({ labelIds: ['DRAFT'] }));
ok('a sent message is not', !isDraft({ labelIds: ['SENT'] }));
ok('a received message is not', !isDraft({ labelIds: ['INBOX', 'UNREAD'] }));
ok('a message without labels is not', !isDraft({}) && !isDraft(null));

ok('stored row, still a draft: draft', classifyStored(200, { labelIds: ['DRAFT'] }) === 'draft');
ok('stored row, really sent: keep', classifyStored(200, { labelIds: ['SENT'] }) === 'keep');
ok('stored row, Gmail has no such id: gone', classifyStored(404, null) === 'gone');
for (const s of [401, 403, 429, 500, 503]) {
  ok(`stored row, Gmail answered ${s}: keep (an error is not evidence)`, classifyStored(s, null) === 'keep');
}

const src = fs.readFileSync(path.join(ROOT, 'supabase/functions/gmail-sync/index.ts'), 'utf8').replace(/\r\n/g, '\n');
ok('the sync search excludes drafts', NO_DRAFTS === '-in:drafts'
  && src.includes('let q = `newer_than:${days}d -in:chats ${NO_DRAFTS}`;'));
const read = src.indexOf('if (isDraft(msg)) continue;');
ok('the sync skips a draft before it becomes a row', read > 0 && read < src.indexOf('candidates.push({'));
const re = src.slice(src.indexOf('async function recheckDrafts'), src.indexOf('Deno.serve('));
ok('recheck copies a row out before deleting it',
  re.indexOf("from('email_log_removed').upsert(") > 0
  && re.indexOf("from('email_log_removed').upsert(") < re.indexOf('.delete()'));
ok('recheck checks its delete (error and empty)', /\.delete\(\)[\s\S]{0,80}\.select\('id'\);\s+if \(del\.error \|\| !del\.data\?\.length\)/.test(re));
ok('recheck only writes when asked to apply', /if \(apply\) \{/.test(re) && /days, body\.recheck === 'apply'\)/.test(src));
ok('recheck runs after the caller is authorised', src.indexOf('requireStaff(req)') < src.indexOf("body.recheck === 'report'"));

console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
process.exit(failures ? 1 : 0);
