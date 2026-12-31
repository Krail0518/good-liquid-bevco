// crm-file-upload: file a document on a client or deal without a browser session.
//
// Used when a document arrives somewhere other than the CRM's own upload form
// (an email attachment, for example) and has to land in Documents. Two calls:
//
//   POST { action:'ticket', client_id | deal_id, ext }
//     -> { path, url }   A signed upload URL for that ONE new path. Storage
//        expires it after 2 hours and refuses to overwrite an existing file.
//   PUT the bytes to `url`.
//   POST { action:'register', path, sha256, name, doc_type, notes?, uploaded_by }
//     -> { document }    Hashes what storage actually holds, and adds the
//        deal_documents row only if it matches.
//
// The row is always internal (client_visible = false). Publishing to the
// portal stays a deliberate act by staff in the CRM. Client and deal are read
// from the path the ticket minted, so a file cannot be registered to a
// different client than the one it was uploaded for.
//
// Callers: the database presenting the Vault held cron secret, or an admin's
// JWT. Portal customers and strangers are refused before anything is read.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.112.4';
import { jsonResponse, errorResponse, handlePreflight } from '../_shared/cors.ts';
import { requireStaff } from '../_shared/auth.ts';
import { isCronCall } from '../_shared/cron-auth.ts';

const URL_ = Deno.env.get('SUPABASE_URL')!;
const KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const BUCKET = 'client-docs';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PATH = new RegExp(`^(?:deal/(${UUID})|(${UUID})/docs)/\\d+_[0-9a-f]{12}\\.([a-z]{3,4})$`);
const EXTS = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'txt', 'png', 'jpg', 'jpeg'];
// Same strings as DOC_TYPES in src/modules/pipeline/deal-docs.js.
const DOC_TYPES = ['NDA', 'Process Authority Letter', 'Formula', 'Label / Artwork',
  'Product Render', 'Market Analysis', 'Manufacturing Agreement', 'Other'];

Deno.serve(async (req: Request): Promise<Response> => {
  const pre = handlePreflight(req); if (pre) return pre;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);
  if (!(await isCronCall(req))) {
    const a = await requireStaff(req, { role: 'admin' });
    if (!a.ok) return errorResponse(a.error || 'Forbidden', a.status);
  }
  let p: Record<string, unknown>;
  try { p = await req.json(); } catch { return errorResponse('Invalid JSON body', 400); }
  const str = (k: string) => String(p[k] ?? '').trim();
  const db = createClient(URL_, KEY, { auth: { persistSession: false } });

  if (p.action === 'ticket') {
    const client = str('client_id'), deal = str('deal_id'), ext = str('ext').toLowerCase();
    if (!!client === !!deal) return errorResponse('Give client_id or deal_id, not both', 400);
    if (!new RegExp(`^${UUID}$`).test(client || deal)) return errorResponse('Invalid id', 400);
    if (!EXTS.includes(ext)) return errorResponse('File type not allowed', 400);
    const { data: owner, error } = await db.from(client ? 'clients' : 'deals').select('id').eq('id', client || deal).maybeSingle();
    if (error) return errorResponse('Could not read the account: ' + error.message, 500);
    if (!owner) return errorResponse('No such client or deal', 404);
    const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const path = `${client ? client + '/docs' : 'deal/' + deal}/${Date.now()}_${rand}.${ext}`;
    const { data, error: ue } = await db.storage.from(BUCKET).createSignedUploadUrl(path);
    if (ue || !data) return errorResponse('Could not create the upload link: ' + (ue?.message || 'no data'), 500);
    return jsonResponse({ path, url: data.signedUrl });
  }

  if (p.action === 'register') {
    const path = str('path'), sha = str('sha256').toLowerCase(), name = str('name');
    const docType = str('doc_type'), by = str('uploaded_by');
    const m = PATH.exec(path);
    if (!m) return errorResponse('Invalid path', 400);
    if (!/^[0-9a-f]{64}$/.test(sha)) return errorResponse('sha256 required', 400);
    if (!name || !by) return errorResponse('name and uploaded_by required', 400);
    if (!DOC_TYPES.includes(docType)) return errorResponse('Unknown doc_type', 400);

    const { data: dup, error: de } = await db.from('deal_documents').select('id').eq('file_path', path).limit(1);
    if (de) return errorResponse('Could not check for a duplicate: ' + de.message, 500);
    if (dup?.length) return errorResponse('That file is already registered', 409);

    const { data: blob, error: fe } = await db.storage.from(BUCKET).download(path);
    if (fe || !blob) return errorResponse('No file at that path', 404);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    const got = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (got !== sha) return errorResponse('The stored file does not match sha256', 409);

    const dealId: string | null = m[1] || null;
    let clientId: string | null = m[2] || null;
    if (dealId) {
      // A deal already converted to a client shows its documents there too.
      const { data: d, error } = await db.from('deals').select('client_id').eq('id', dealId).maybeSingle();
      if (error || !d) return errorResponse('Could not read the deal', 500);
      clientId = d.client_id;
    }
    const { data: row, error: ie } = await db.from('deal_documents').insert([{
      deal_id: dealId, client_id: clientId, doc_type: docType, name, notes: str('notes') || null,
      file_path: path, file_type: m[3], uploaded_by: by, client_visible: false,
    }]).select('id, deal_id, client_id, name, file_path, client_visible');
    if (ie || !row?.length) return errorResponse('Could not save the document: ' + (ie?.message || 'no row'), 500);
    return jsonResponse({ document: row[0] });
  }
  return errorResponse('Unknown action', 400);
});
