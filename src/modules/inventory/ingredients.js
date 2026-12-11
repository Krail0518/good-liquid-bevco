/* ============================================================
   ingredients.js — Ingredient receiving and container tracking
   ============================================================
   The floor SOP this page runs:
     1. Receive and inspect a delivery against the packing slip.
     2. Create ONE record per physical container (box, bag, pail, bottle),
        even when several hold the same ingredient. Owner is a client (their
        material, optionally for one job) or Good Liquid shared stock.
     3. Print a QR label for each container. The QR is a link to the live
        record (/?ing=GL-000142), so quantities and locations change without
        reprinting.
     4. Assign a location (shelf, rack, cooler, pallet position).
     5. Scan to update: move, open, use, count, release, hold, reject,
        discard. Every one of those is an ing_events row.

   Job dashboard: each job (project) lists the ingredients it needs. The
   statuses Needed / Ordered are stored on the line; Partially received,
   Received - hold, Available and Depleted are derived from the stock
   reserved for the line (lineStatus below), never stored.

   Tables (staff only): ing_locations, ing_containers, ing_requirements,
   ing_allocations, ing_events, ing_documents. See
   supabase/migrations/20261211120000_ingredient_tracking.sql.

   THE RULES ARE IN THE DATABASE. Staff cannot update a container's
   quantity, status or location at all: those change only by inserting an
   ing_events row, which a trigger validates and applies. Reservations can
   never exceed what is left in a container, and a client's material can
   only be reserved for that client's jobs. The checks in this page are
   there to give a clear message first; they are never the guard.

   Every write checks what the server did (CLAUDE.md rule 4): .select()
   after it, and an error OR an unexpected row count is a failure.
   Everything a person or supplier can type goes through esc() (rule 5).

   Controls use data-ing="<action>" and one delegated listener, so the
   module's actions are a private allowlist (ACTIONS), not window globals.

   Exposes:
     window.glRenderIngredients()     — fills #cpg-ingredients
     window.glOpenIngredient(code)    — opens a container record by code
     window.glIngInternals            — pure functions, for tests
   ============================================================ */
(function(){
  'use strict';

  // ── Constants ──────────────────────────────────────────────
  var PAGE = 'ingredients';
  var CODE_RE = /^GL-\d{6,}$/;
  var DEEP_PARAM = 'ing';
  var DEEP_KEY = 'gl-ing-open';
  var EXPIRY_WARN_DAYS = 30;
  var QR_SRC = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js';
  // sha384 of qrcode.js in the npm tarball qrcode-generator@1.4.4, which
  // jsDelivr's /npm/ path serves unmodified.
  var QR_SRI = 'sha384-8FWZA6BGMXhsfO+BLtrJK0We6gg5o1JyO8xQm6peWDEUs17ACA5ziE/NIAkl9z2k';

  // factor = how many of the dimension's base unit (g, mL, each) one unit is
  var UNITS = {
    g:    { dim: 'mass',   f: 1 },
    kg:   { dim: 'mass',   f: 1000 },
    lb:   { dim: 'mass',   f: 453.59237 },
    oz:   { dim: 'mass',   f: 28.349523125 },
    mL:   { dim: 'volume', f: 1 },
    L:    { dim: 'volume', f: 1000 },
    gal:  { dim: 'volume', f: 3785.411784 },
    each: { dim: 'count',  f: 1 }
  };
  var UNIT_ORDER = ['kg','g','lb','oz','L','mL','gal','each'];
  var EPS = 0.0005;

  var STATUS_LABEL = {
    hold: 'Received — awaiting release',
    available: 'Available',
    depleted: 'Depleted',
    rejected: 'Rejected',
    discarded: 'Discarded'
  };
  var LINE_LABEL = {
    needed: 'Needed',
    ordered: 'Ordered',
    partial: 'Partially received',
    hold: 'Received — hold',
    available: 'Available',
    depleted: 'Depleted'
  };
  var BADGE = {
    needed:    'background:rgba(255,255,255,.07);color:#9aa7bd',
    ordered:   'background:rgba(26,111,255,.14);color:#6b9fff',
    partial:   'background:rgba(245,200,66,.14);color:#f5c842',
    hold:      'background:rgba(231,126,34,.16);color:#f0a35e',
    available: 'background:rgba(29,158,117,.16);color:#1D9E75',
    depleted:  'background:rgba(255,255,255,.05);color:#6b87ad',
    rejected:  'background:rgba(231,76,60,.14);color:#e74c3c',
    discarded: 'background:rgba(231,76,60,.10);color:#c0645a'
  };
  var EVENT_LABEL = {
    receive: 'Received', move: 'Moved', open: 'Opened', use: 'Used', adjust: 'Counted',
    release: 'Released', hold: 'Put on hold', reject: 'Rejected', discard: 'Discarded', label: 'Label printed',
    inspect: 'Receiving checks updated'
  };
  var DOC_LABEL = { label_photo: 'Label photo', packing_slip: 'Packing slip', coa: 'COA', other: 'Other' };
  // Documents a container can be marked as needing before release
  // (ing_containers.docs_required), chosen per container at receiving.
  var DOC_REQ = [['coa', 'COA (certificate of analysis)'], ['packing_slip', 'Packing slip'], ['label_photo', 'Supplier label photo']];
  var CHECKS = [['identity_ok', 'Identity matches the order'], ['packing_slip_ok', 'Quantity matches the packing slip'],
                ['condition_ok', 'Condition OK (no damage, seals intact, temperature OK)']];
  var CHECK_SHORT = { identity_ok: 'identity', packing_slip_ok: 'packing slip', condition_ok: 'condition' };
  var LOC_KINDS = ['shelf','rack','cooler','freezer','pallet','quarantine','other'];

  // ── Pure helpers (exported for tests) ──────────────────────
  function num(n){ var v = Number(n); return isFinite(v) ? v : 0; }

  // "Same ingredient": the rule of public.ing_ingredient_key() in
  // 20261211120000_ingredient_tracking.sql (NFKC, whitespace collapsed,
  // trimmed, lower case). Here it only narrows the choices; the database
  // refuses a reservation across ingredients whatever the page sends.
  function ingKey(s){
    var k = String(s == null ? '' : s);
    if(k.normalize) k = k.normalize('NFKC');
    k = k.replace(/\s+/g, ' ').trim().toLowerCase();
    return k || null;
  }
  function sameIngredient(a, b){ var x = ingKey(a); return x != null && x === ingKey(b); }

  // What stands between a container on hold and release, in the words the
  // database uses (ing_guard_event, kind 'release'). A check is true = pass,
  // false = FAILED, null = not checked; each needed document must be attached.
  function releaseBlockers(c, docs){
    var out = [];
    CHECKS.forEach(function(x){
      var v = c[x[0]];
      if(v === false) out.push(CHECK_SHORT[x[0]] + ' FAILED');
      else if(v !== true) out.push(CHECK_SHORT[x[0]] + ' not checked');
    });
    (c.docs_required || []).forEach(function(k){
      if(!(docs || []).some(function(d){ return d.kind === k; })) out.push((DOC_LABEL[k] || k) + ' not attached');
    });
    return out;
  }
  function checkSelect(id, v){
    return '<select id="' + id + '" style="' + INP + ';max-width:170px">' +
      '<option value=""' + (v == null ? ' selected' : '') + '>Not checked</option>' +
      '<option value="pass"' + (v === true ? ' selected' : '') + '>Pass</option>' +
      '<option value="fail"' + (v === false ? ' selected' : '') + '>Fail</option></select>';
  }
  function checkVal(root, id){ var v = val(root, id); return v === 'pass' ? true : v === 'fail' ? false : null; }
  function checkRows(prefix, c){
    return CHECKS.map(function(x){
      return '<div style="display:flex;gap:10px;align-items:center;justify-content:space-between;font-size:13px;padding:4px 0">' +
        '<span>' + esc(x[1]) + '</span>' + checkSelect(prefix + x[0], c ? c[x[0]] : null) + '</div>';
    }).join('');
  }
  function docReqBoxes(prefix, chosen){
    return DOC_REQ.map(function(x){
      return '<label style="display:inline-flex;gap:6px;align-items:center;font-size:13px;margin:4px 14px 4px 0"><input type="checkbox" id="' + prefix + x[0] + '"' +
        ((chosen || []).indexOf(x[0]) !== -1 ? ' checked' : '') + ' style="width:18px;height:18px"> ' + esc(x[1]) + '</label>';
    }).join('');
  }
  function docReqVal(root, prefix){
    return DOC_REQ.map(function(x){ return x[0]; }).filter(function(k){ var el = root.querySelector('#' + prefix + k); return el && el.checked; });
  }
  function convert(q, from, to){
    var a = UNITS[from], b = UNITS[to];
    if(!a || !b || a.dim !== b.dim) return null;
    return num(q) * a.f / b.f;
  }
  function fmtQty(q, unit){
    var s = num(q).toLocaleString('en-US', { maximumFractionDigits: 3 });
    return unit ? s + ' ' + unit : s;
  }

  // The job dashboard status for one requirement line. allocs carry
  // { qty_allocated, qty_used, container: { status, unit } }, in the
  // CONTAINER's unit; everything is converted to the line's unit.
  //   nothing reserved yet           -> the stored order_status (needed/ordered)
  //   reserved < required            -> partial
  //   nothing left open on any of it -> depleted (all used or written off)
  //   used + released open >= need   -> available
  //   otherwise (some still on hold) -> hold
  function lineStatus(req, allocs){
    var out = { required: num(req.required_qty), unit: req.unit, received: 0, used: 0, available: 0, hold: 0, mismatched: 0 };
    (allocs || []).forEach(function(a){
      var cu = a.container && a.container.unit;
      var alloc = convert(a.qty_allocated, cu, req.unit);
      var used = convert(a.qty_used, cu, req.unit);
      if(alloc == null || used == null){ out.mismatched++; return; }
      var open = alloc - used;
      out.received += alloc;
      out.used += used;
      var st = a.container && a.container.status;
      if(st === 'available') out.available += open;
      else if(st === 'hold') out.hold += open;
    });
    var r = out.required;
    if(out.received <= EPS) out.status = req.order_status === 'ordered' ? 'ordered' : 'needed';
    else if(out.received < r - EPS) out.status = 'partial';
    else if(out.available + out.hold <= EPS) out.status = 'depleted';
    else if(out.used + out.available >= r - EPS) out.status = 'available';
    else out.status = 'hold';
    out.short = Math.max(r - out.received, 0);
    return out;
  }

  // What a scanned value refers to: a full link (/?ing=GL-000142) or the bare
  // code typed or read off the label.
  function parseScan(raw){
    var s = String(raw == null ? '' : raw).trim();
    var m = /[?&]ing=([^&#\s]+)/.exec(s);
    if(m){ try { s = decodeURIComponent(m[1]); } catch(e){ s = m[1]; } }
    s = s.toUpperCase().replace(/\s+/g, '');
    if(/^\d{1,9}$/.test(s)) s = 'GL-' + s.padStart(6, '0');
    return CODE_RE.test(s) ? s : null;
  }
  function deepLink(code){ return location.origin + '/?' + DEEP_PARAM + '=' + encodeURIComponent(code); }

  function daysUntil(iso){
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    if(!m) return null;
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    var t = new Date(); t.setHours(0,0,0,0);
    return Math.round((d - t) / 86400000);
  }

  // ── General helpers ────────────────────────────────────────
  function sb(){ return window.supa || null; }
  function esc(s){
    return String(s == null ? '' : s).replace(/[<>&"']/g, function(c){
      return {'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'}[c];
    });
  }
  function fmtDate(iso){
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? (m[2] + '/' + m[3] + '/' + m[1]) : '';
  }
  function fmtTs(ts){
    if(!ts) return '';
    var d = new Date(ts); if(isNaN(d)) return String(ts);
    return d.toLocaleString('en-US', { month:'2-digit', day:'2-digit', year:'numeric', hour:'numeric', minute:'2-digit' });
  }
  function errMsg(e){ return (e && (e.message || e.error_description || e.details)) || String(e); }
  function audit(action, id, detail){
    try { if(typeof window.glAudit === 'function') window.glAudit(action, String(id || ''), detail || {}); } catch(e){}
  }
  // Rule 4. A write is a failure if it errored OR touched nothing.
  function checked(res, expectRows, what){
    if(res.error) throw res.error;
    var rows = res.data || [];
    if(!rows.length || (expectRows != null && rows.length !== expectRows)){
      throw new Error((what || 'Save') + ' did not take effect (' + rows.length + ' rows). You may not have access.');
    }
    return rows;
  }
  function badge(key, text){
    return '<span style="display:inline-block;padding:2px 9px;border-radius:20px;font-size:10.5px;font-weight:700;letter-spacing:.3px;white-space:nowrap;' +
      (BADGE[key] || BADGE.needed) + '">' + esc(text || key) + '</span>';
  }
  // THE one place this module assigns HTML. Every caller builds its string
  // with esc() on each interpolated value (CLAUDE.md rule 5); keeping the
  // sink in one function keeps that contract reviewable in one spot.
  function putHtml(el, html){ if(el) el.innerHTML = html; }
  var INP = 'width:100%;padding:9px 10px;background:#0a1628;border:1px solid rgba(255,255,255,.12);border-radius:7px;color:#fff;font-size:14px;box-sizing:border-box';
  function field(label, inner, span){
    return '<div' + (span ? ' style="grid-column:1/-1"' : '') + '><label style="display:block;font-size:11px;color:#9aa7bd;margin:0 0 4px">' +
      esc(label) + '</label>' + inner + '</div>';
  }
  function grid(html){ return '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px">' + html + '</div>'; }
  function note(kind, text){
    var c = kind === 'err' ? '#ff8579' : kind === 'warn' ? '#f5c842' : kind === 'ok' ? '#5fcf9e' : '#9aa7bd';
    return '<div style="font-size:12.5px;color:' + c + ';padding:9px 12px;border-radius:8px;background:rgba(255,255,255,.04);margin:8px 0">' + esc(text) + '</div>';
  }
  function btn(action, label, opts){
    opts = opts || {};
    return '<button type="button" class="cbtn' + (opts.pri ? ' pri' : '') + '" data-ing="' + esc(action) + '"' +
      (opts.arg != null ? ' data-arg="' + esc(opts.arg) + '"' : '') +
      (opts.arg2 != null ? ' data-arg2="' + esc(opts.arg2) + '"' : '') +
      (opts.id ? ' id="' + esc(opts.id) + '"' : '') +
      ' style="justify-content:center;' + (opts.style || '') + '">' + esc(label) + '</button>';
  }
  function unitOptions(sel){
    return UNIT_ORDER.map(function(u){ return '<option value="' + u + '"' + (u === sel ? ' selected' : '') + '>' + u + '</option>'; }).join('');
  }
  function val(root, sel){ var el = root.querySelector(sel); return el ? String(el.value == null ? '' : el.value).trim() : ''; }
  function posNum(v){ var n = Number(v); return isFinite(n) && n > 0 ? n : null; }

  function overlay(id, title, maxW){
    var prior = document.getElementById(id); if(prior) prior.remove();
    var ov = document.createElement('div');
    ov.id = id;
    ov.className = 'ing-ov';
    ov.setAttribute('style','position:fixed;inset:0;z-index:900;background:rgba(6,13,26,.95);backdrop-filter:blur(14px);display:flex;align-items:flex-start;justify-content:center;padding:14px;overflow-y:auto');
    ov.addEventListener('click', function(e){ if(e.target === ov) ov.remove(); });
    putHtml(ov, '<div style="background:#142238;border:1px solid rgba(0,229,192,.2);border-radius:16px;padding:18px;width:100%;max-width:' + (maxW || 560) + 'px;color:#fff">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:10px">' +
        '<div style="font-family:var(--ff-disp);font-size:17px;letter-spacing:1.5px;color:var(--teal)">' + esc(title) + '</div>' +
        '<button type="button" data-ing="closeOverlay" style="background:none;border:none;color:#9aa7bd;font-size:22px;cursor:pointer;padding:4px 8px" aria-label="Close">✕</button>' +
      '</div><div class="ing-ov-body"></div><div class="ing-ov-msg"></div></div>');
    document.body.appendChild(ov);
    return ov;
  }
  // Every overlay body is built with esc() on each interpolated value.
  function ovBody(ov, html){ putHtml(ov.querySelector('.ing-ov-body'), html); }
  function ovMsg(ov, kind, text){ putHtml(ov.querySelector('.ing-ov-msg'), text ? note(kind, text) : ''); }
  function closeOv(id){ var o = document.getElementById(id); if(o) o.remove(); }

  // ── State and shared data ──────────────────────────────────
  var state = {
    tab: 'containers', filter: 'onhand', owner: '', search: '', jobClient: '',
    clients: [], projects: [], locations: [], loaded: false
  };

  var CONTAINER_COLS = 'id,container_code,ingredient,ingredient_key,supplier,supplier_item_code,supplier_lot,expiry_date,retest_date,' +
    'client_id,project_id,contents,unit,qty_received,qty_remaining,status,location_id,opened_at,identity_ok,packing_slip_ok,' +
    'condition_ok,docs_required,inspection_notes,notes,received_by,received_at,released_by,released_at';
  var ALLOC_COLS = 'id,container_id,requirement_id,qty_allocated,qty_used';
  var REQ_COLS = 'id,project_id,client_id,ingredient,ingredient_key,required_qty,unit,order_status,supplier,po_number,expected_date,notes';

  async function loadShared(force){
    if(state.loaded && !force) return;
    var c = await sb().from('clients').select('id,name').order('name');
    if(c.error) throw c.error;
    var p = await sb().from('projects').select('id,client_id,name,product_name,status').is('archived_at', null).order('name');
    if(p.error) throw p.error;
    var l = await sb().from('ing_locations').select('id,name,kind,active,notes').order('name');
    if(l.error) throw l.error;
    state.clients = c.data || [];
    state.projects = p.data || [];
    state.locations = l.data || [];
    state.loaded = true;
  }
  function byId(list, id){ for(var i = 0; i < list.length; i++){ if(list[i].id === id) return list[i]; } return null; }
  function clientName(id){ var c = byId(state.clients, id); return c ? c.name : ''; }
  function projectName(id){ var p = byId(state.projects, id); return p ? (p.name || p.product_name || '') : ''; }
  function locationName(id){ var l = byId(state.locations, id); return l ? l.name : ''; }
  function ownerText(c){
    if(!c.client_id) return 'Good Liquid shared stock';
    var s = clientName(c.client_id) || 'Client';
    var j = c.project_id ? projectName(c.project_id) : '';
    return j ? s + ' — ' + j : s;
  }
  function clientOptions(sel, withShared){
    return (withShared ? '<option value="__gl__"' + (sel === '__gl__' ? ' selected' : '') + '>Good Liquid shared stock</option>' : '') +
      state.clients.map(function(c){ return '<option value="' + esc(c.id) + '"' + (c.id === sel ? ' selected' : '') + '>' + esc(c.name) + '</option>'; }).join('');
  }
  function projectOptions(clientId, sel, emptyLabel){
    return '<option value="">' + esc(emptyLabel || 'No specific job') + '</option>' +
      state.projects.filter(function(p){ return p.client_id === clientId; }).map(function(p){
        return '<option value="' + esc(p.id) + '"' + (p.id === sel ? ' selected' : '') + '>' + esc(p.name || p.product_name || 'Job') + '</option>';
      }).join('');
  }
  function locationOptions(sel, emptyLabel){
    return '<option value="">' + esc(emptyLabel || 'Choose a location…') + '</option>' +
      state.locations.filter(function(l){ return l.active || l.id === sel; }).map(function(l){
        return '<option value="' + esc(l.id) + '"' + (l.id === sel ? ' selected' : '') + '>' + esc(l.name) + '</option>';
      }).join('');
  }

  // ── Page shell ─────────────────────────────────────────────
  var TABS = [['containers','📦 Containers'], ['jobs','📋 Job dashboard'], ['locations','📍 Locations']];

  window.glRenderIngredients = function glRenderIngredients(){
    var host = document.getElementById('cpg-ingredients');
    if(!host) return;
    putHtml(host,
      '<div class="cph">' +
        '<div><div class="cpt">INGREDIENTS</div>' +
        '<div class="cps">Receive once, label every container, then scan to find, move and use it</div></div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
          btn('scan', '📷 Scan') +
          btn('receive', '+ Receive delivery', { pri: true }) +
        '</div>' +
      '</div>' +
      '<div style="display:flex;gap:8px;margin:0 0 12px;flex-wrap:wrap">' +
        '<input id="ing-find" type="search" placeholder="Container ID (GL-000142), ingredient or supplier lot" autocomplete="off" style="' + INP + ';flex:1;min-width:220px" value="' + esc(state.search) + '">' +
        btn('find', 'Find') +
      '</div>' +
      '<div class="cpills" id="ing-tabs">' + TABS.map(function(t){
        return '<span class="cpill' + (t[0] === state.tab ? ' act' : '') + '" data-ing="tab" data-arg="' + t[0] + '">' + esc(t[1]) + '</span>';
      }).join('') + '</div>' +
      '<div id="ing-body"></div>');
    var f = host.querySelector('#ing-find');
    if(f) f.addEventListener('keydown', function(e){ if(e.key === 'Enter'){ e.preventDefault(); find(f.value); } });
    renderTab();
  };

  function setBody(html){ putHtml(document.getElementById('ing-body'), html); }

  async function renderTab(){
    if(!window.currentUser) return;
    if(!sb()){ setBody(note('err', 'Supabase not ready.')); return; }
    setBody('<div style="color:#9aa7bd;font-size:13px;padding:14px 0">Loading…</div>');
    try {
      await loadShared();
      if(state.tab === 'containers') await renderContainers();
      else if(state.tab === 'jobs') await renderJobs();
      else if(state.tab === 'locations') renderLocations();
    } catch(e){ setBody(note('err', 'Could not load: ' + errMsg(e))); }
  }

  // ════════════════════════════════════════════════════════════
  // 1. CONTAINERS
  // ════════════════════════════════════════════════════════════
  var FILTERS = [['onhand','On hand'], ['hold','Awaiting release'], ['available','Available'], ['closed','Empty / closed'], ['all','All']];

  async function renderContainers(){
    var q = sb().from('ing_containers').select(CONTAINER_COLS).order('received_at', { ascending: false }).limit(500);
    if(state.filter === 'onhand') q = q.in('status', ['hold','available']);
    else if(state.filter === 'closed') q = q.in('status', ['depleted','rejected','discarded']);
    else if(state.filter !== 'all') q = q.eq('status', state.filter);
    if(state.owner === '__gl__') q = q.is('client_id', null);
    else if(state.owner) q = q.eq('client_id', state.owner);
    var r = await q;
    if(r.error) throw r.error;
    var rows = r.data || [];
    var ids = rows.map(function(c){ return c.id; });
    var open = {};
    if(ids.length){
      var a = await sb().from('ing_allocations').select('container_id,qty_allocated,qty_used').in('container_id', ids);
      if(a.error) throw a.error;
      (a.data || []).forEach(function(x){ open[x.container_id] = (open[x.container_id] || 0) + num(x.qty_allocated) - num(x.qty_used); });
    }
    var head =
      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:4px 0 10px">' +
        FILTERS.map(function(f){
          return '<span class="cpill' + (f[0] === state.filter ? ' act' : '') + '" data-ing="filter" data-arg="' + f[0] + '">' + esc(f[1]) + '</span>';
        }).join('') +
        '<select id="ing-owner" style="' + INP + ';width:auto;min-width:200px;margin-left:auto"><option value="">All owners</option>' + clientOptions(state.owner, true) + '</select>' +
      '</div>';
    if(!rows.length){
      setBody(head + note('', 'No containers here yet. Use + Receive delivery to record one.'));
      wireOwner();
      return;
    }
    setBody(head +
      '<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12.5px">' +
      '<thead><tr style="color:#9aa7bd;text-align:left;font-size:11px">' +
        '<th style="padding:7px 6px">Container</th><th style="padding:7px 6px">Ingredient</th><th style="padding:7px 6px">Owner / job</th>' +
        '<th style="padding:7px 6px;text-align:right">Remaining</th><th style="padding:7px 6px">Location</th>' +
        '<th style="padding:7px 6px">Status</th><th style="padding:7px 6px">Expires</th></tr></thead><tbody>' +
      rows.map(function(c){
        var res = open[c.id] || 0;
        var exp = c.expiry_date || c.retest_date;
        var dl = daysUntil(exp);
        var expCol = dl == null ? '#9aa7bd' : dl < 0 ? '#ff8579' : dl <= EXPIRY_WARN_DAYS ? '#f5c842' : '#cfd9e6';
        return '<tr data-ing="open" data-arg="' + esc(c.container_code) + '" style="border-top:1px solid rgba(255,255,255,.06);cursor:pointer">' +
          '<td style="padding:8px 6px;font-family:monospace;font-weight:700;color:var(--teal)">' + esc(c.container_code) + '</td>' +
          '<td style="padding:8px 6px">' + esc(c.ingredient) + (c.supplier_lot ? '<div style="font-size:11px;color:#9aa7bd">Lot ' + esc(c.supplier_lot) + '</div>' : '') + '</td>' +
          '<td style="padding:8px 6px">' + esc(ownerText(c)) + '</td>' +
          '<td style="padding:8px 6px;text-align:right;white-space:nowrap">' + esc(fmtQty(c.qty_remaining, c.unit)) +
            (res > EPS ? '<div style="font-size:11px;color:#f5c842">' + esc(fmtQty(res, c.unit)) + ' reserved</div>' : '') + '</td>' +
          '<td style="padding:8px 6px">' + esc(locationName(c.location_id) || '—') + '</td>' +
          '<td style="padding:8px 6px">' + badge(c.status, STATUS_LABEL[c.status]) + '</td>' +
          '<td style="padding:8px 6px;color:' + expCol + ';white-space:nowrap">' + esc(fmtDate(exp) || '—') + '</td>' +
        '</tr>';
      }).join('') +
      '</tbody></table></div>' +
      (rows.length >= 500 ? note('warn', 'Showing the 500 most recent. Narrow by owner or status to see older containers.') : ''));
    wireOwner();
  }
  function wireOwner(){
    var s = document.getElementById('ing-owner');
    if(s) s.addEventListener('change', function(){ state.owner = s.value; renderTab(); });
  }

  async function find(raw){
    state.search = String(raw || '').trim();
    var code = parseScan(state.search);
    if(code) return openRecord(code);
    if(!state.search) return;
    await loadShared();
    var term = state.search.replace(/[%_,()*]/g, ' ').trim();
    if(!term) return;
    var r = await sb().from('ing_containers').select(CONTAINER_COLS)
      .or('ingredient.ilike.%' + term + '%,supplier_lot.ilike.%' + term + '%,supplier.ilike.%' + term + '%')
      .order('received_at', { ascending: false }).limit(50);
    if(r.error){ alert(errMsg(r.error)); return; }
    var rows = r.data || [];
    if(rows.length === 1) return openRecord(rows[0].container_code);
    var ov = overlay('ing-results', '🔎 ' + rows.length + ' MATCH' + (rows.length === 1 ? '' : 'ES'), 640);
    ovBody(ov, rows.length ? rows.map(function(c){
      return '<div data-ing="open" data-arg="' + esc(c.container_code) + '" style="padding:10px;border-radius:8px;background:rgba(255,255,255,.04);margin-bottom:6px;cursor:pointer">' +
        '<b style="font-family:monospace;color:var(--teal)">' + esc(c.container_code) + '</b> · ' + esc(c.ingredient) +
        ' · ' + esc(fmtQty(c.qty_remaining, c.unit)) + ' · ' + esc(locationName(c.location_id) || 'no location') + ' ' + badge(c.status, STATUS_LABEL[c.status]) +
        '<div style="font-size:11.5px;color:#9aa7bd;margin-top:2px">' + esc(ownerText(c)) + '</div></div>';
    }).join('') : note('', 'Nothing matches "' + state.search + '".'));
  }

  // ════════════════════════════════════════════════════════════
  // 2. THE CONTAINER RECORD (what a scan opens)
  // ════════════════════════════════════════════════════════════
  async function loadRecord(code){
    var r = await sb().from('ing_containers').select(CONTAINER_COLS).eq('container_code', code).limit(1);
    if(r.error) throw r.error;
    var c = (r.data || [])[0];
    if(!c) return null;
    var ev = await sb().from('ing_events').select('id,kind,qty,note,qty_after,status_after,location_after,allocation_id,created_by,created_at')
      .eq('container_id', c.id).order('created_at', { ascending: false }).limit(200);
    if(ev.error) throw ev.error;
    var al = await sb().from('ing_allocations').select(ALLOC_COLS + ',req:ing_requirements(' + REQ_COLS + ')').eq('container_id', c.id);
    if(al.error) throw al.error;
    var dc = await sb().from('ing_documents').select('id,kind,path,filename,created_at').eq('container_id', c.id).order('created_at');
    if(dc.error) throw dc.error;
    var people = {};
    var ids = [c.received_by, c.released_by].concat((ev.data || []).map(function(e){ return e.created_by; })).filter(Boolean);
    if(ids.length){
      var pr = await sb().from('profiles').select('id,name,email').in('id', ids.filter(function(x, i, a){ return a.indexOf(x) === i; }));
      if(!pr.error) (pr.data || []).forEach(function(p){ people[p.id] = p.name || p.email || ''; });
    }
    return { c: c, events: ev.data || [], allocs: al.data || [], docs: dc.data || [], people: people };
  }

  async function openRecord(code){
    code = parseScan(code);
    if(!code){ alert('That is not a container ID. They look like GL-000142.'); return; }
    closeOv('ing-results');
    await loadShared();
    var d = await loadRecord(code);
    var ov = overlay('ing-record', '🫙 ' + code, 640);
    if(!d){ ovBody(ov, note('err', 'No container ' + code + ' was found.')); return; }
    renderRecord(ov, d);
  }
  window.glOpenIngredient = function(code){ return openRecord(code).catch(function(e){ alert(errMsg(e)); }); };

  function openQty(d){
    return d.allocs.reduce(function(s, a){ return s + num(a.qty_allocated) - num(a.qty_used); }, 0);
  }

  function renderRecord(ov, d){
    var c = d.c;
    var res = openQty(d);
    var live = c.status === 'hold' || c.status === 'available';
    var exp = c.expiry_date ? fmtDate(c.expiry_date) : '';
    var ret = c.retest_date ? fmtDate(c.retest_date) : '';
    var dl = daysUntil(c.expiry_date || c.retest_date);
    var row = function(k, v, raw){
      return '<tr><td style="padding:6px 8px 6px 0;color:#9aa7bd;font-size:12px;vertical-align:top;white-space:nowrap">' + esc(k) + '</td>' +
        '<td style="padding:6px 0;font-size:13.5px">' + (raw ? v : esc(v)) + '</td></tr>';
    };
    var insp = [['identity_ok','Identity'], ['packing_slip_ok','Matches packing slip'], ['condition_ok','Condition']].map(function(x){
      var v = c[x[0]];
      return esc(x[1]) + ' ' + (v === true ? '<span style="color:#5fcf9e">✓ pass</span>' : v === false ? '<span style="color:#ff8579">✗ FAILED</span>' : '<span style="color:#6b87ad">not checked</span>');
    }).join(' · ');
    var needDocs = (c.docs_required || []).map(function(k){
      var has = d.docs.some(function(x){ return x.kind === k; });
      return esc(DOC_LABEL[k] || k) + ' ' + (has ? '<span style="color:#5fcf9e">attached</span>' : '<span style="color:#f5c842">missing</span>');
    }).join(' · ');
    var blockers = c.status === 'hold' ? releaseBlockers(c, d.docs) : [];

    var actions = '';
    if(live){
      actions += btn('move', '📍 Move', { arg: c.container_code });
      if(c.status === 'available') actions += btn('use', '➖ Use', { arg: c.container_code, pri: true });
      if(!c.opened_at) actions += btn('openC', '✂ Opened', { arg: c.container_code });
      actions += btn('count', '🔢 Count', { arg: c.container_code });
      if(c.status === 'hold') actions += btn('inspect', '☑ Receiving checks', { arg: c.container_code });
      if(c.status === 'hold') actions += btn('release', '✅ Release', { arg: c.container_code });
      if(c.status === 'available') actions += btn('hold', '⏸ Put on hold', { arg: c.container_code });
      actions += btn('reserve', '🔖 Reserve for job', { arg: c.container_code });
      if(c.status === 'hold') actions += btn('reject', '⛔ Reject', { arg: c.container_code });
      actions += btn('discard', '🗑 Discard', { arg: c.container_code });
    } else if(c.status === 'depleted'){
      actions += btn('count', '🔢 Count (found more)', { arg: c.container_code });
      actions += btn('move', '📍 Move', { arg: c.container_code });
      actions += btn('discard', '🗑 Discard', { arg: c.container_code });
    }
    actions += btn('label', '🖨 Print label', { arg: c.container_code });
    actions += btn('attach', '📎 Attach document', { arg: c.container_code });
    actions += btn('edit', '✏️ Edit details', { arg: c.container_code });

    var allocHtml = d.allocs.length ? d.allocs.map(function(a){
      var rq = a.req || {};
      var openA = num(a.qty_allocated) - num(a.qty_used);
      return '<div style="display:flex;gap:8px;align-items:center;padding:7px 9px;border-radius:7px;background:rgba(255,255,255,.04);margin-bottom:5px;font-size:12.5px;flex-wrap:wrap">' +
        '<div style="flex:1;min-width:180px"><b>' + esc(clientName(rq.client_id) || 'Client') + ' — ' + esc(projectName(rq.project_id) || 'job') + '</b>' +
          '<div style="color:#9aa7bd;font-size:11.5px">' + esc(rq.ingredient || '') + ' · reserved ' + esc(fmtQty(a.qty_allocated, c.unit)) + ', used ' + esc(fmtQty(a.qty_used, c.unit)) + ', open ' + esc(fmtQty(openA, c.unit)) + '</div></div>' +
        (live ? btn('editAlloc', '✏️', { arg: a.id, arg2: c.container_code, style: 'padding:5px 9px' }) : '') +
        (live && num(a.qty_used) <= EPS ? btn('dropAlloc', '✕', { arg: a.id, arg2: c.container_code, style: 'padding:5px 9px' }) : '') +
      '</div>';
    }).join('') : '<div style="font-size:12px;color:#9aa7bd">Not reserved for any job.</div>';

    var docHtml = d.docs.length ? d.docs.map(function(x){
      return '<span style="display:inline-flex;gap:4px;align-items:center;margin:0 6px 6px 0">' +
        btn('viewDoc', '📄 ' + (DOC_LABEL[x.kind] || 'Document') + (x.filename ? ': ' + x.filename.slice(0, 28) : ''), { arg: x.path, style: 'padding:5px 10px;font-size:12px' }) + '</span>';
    }).join('') : '<div style="font-size:12px;color:#9aa7bd">No label photo, packing slip or COA attached yet.</div>';

    var hist = d.events.map(function(e){
      var extra = '';
      if(e.kind === 'use') extra = ' ' + fmtQty(e.qty, c.unit) + (e.allocation_id ? ' for a job' : ' (unreserved)');
      else if(e.kind === 'adjust') extra = ' to ' + fmtQty(e.qty, c.unit);
      else if(e.kind === 'receive') extra = ' ' + fmtQty(e.qty, c.unit);
      if(e.kind === 'move' || (e.kind === 'receive' && e.location_after)) extra += ' → ' + (locationName(e.location_after) || 'location');
      return '<div style="padding:6px 0;border-top:1px solid rgba(255,255,255,.06);font-size:12px">' +
        '<b>' + esc(EVENT_LABEL[e.kind] || e.kind) + '</b>' + esc(extra) +
        ' <span style="color:#9aa7bd">· left ' + esc(fmtQty(e.qty_after, c.unit)) + ' · ' + esc(fmtTs(e.created_at)) + ' · ' + esc(d.people[e.created_by] || '') + '</span>' +
        (e.note ? '<div style="color:#cfd9e6;margin-top:2px">' + esc(e.note) + '</div>' : '') + '</div>';
    }).join('');

    ovBody(ov,
      '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:8px">' +
        '<div style="font-size:19px;font-weight:700">' + esc(c.ingredient) + '</div>' + badge(c.status, STATUS_LABEL[c.status]) + '</div>' +
      '<table style="width:100%;border-collapse:collapse;margin-bottom:10px">' +
        row('Container ID', '<span style="font-family:monospace;font-weight:700;color:var(--teal)">' + esc(c.container_code) + '</span>', true) +
        row('Client / job', ownerText(c)) +
        row('Contents', c.contents || '—') +
        row('Quantity remaining', '<b style="font-size:16px">' + esc(fmtQty(c.qty_remaining, c.unit)) + '</b> of ' + esc(fmtQty(c.qty_received, c.unit)) + ' received' +
          (res > EPS ? ' · <span style="color:#f5c842">' + esc(fmtQty(res, c.unit)) + ' reserved</span> · ' + esc(fmtQty(Math.max(num(c.qty_remaining) - res, 0), c.unit)) + ' free' : ''), true) +
        row('Supplier', [c.supplier, c.supplier_item_code].filter(Boolean).join(' · ') || '—') +
        row('Supplier lot', c.supplier_lot || '—') +
        row('Expiration / retest', (exp ? 'Exp ' + exp : '') + (exp && ret ? ' · ' : '') + (ret ? 'Retest ' + ret : '') || '—') +
        (dl != null && dl <= EXPIRY_WARN_DAYS ? row('', '<span style="color:' + (dl < 0 ? '#ff8579' : '#f5c842') + '">' + esc(dl < 0 ? 'Past date by ' + (-dl) + ' days' : dl + ' days left') + '</span>', true) : '') +
        row('Location', locationName(c.location_id) || 'Not assigned') +
        row('Receiving status', STATUS_LABEL[c.status] + (c.released_at ? ' (released ' + fmtTs(c.released_at) + (d.people[c.released_by] ? ' by ' + d.people[c.released_by] : '') + ')' : '')) +
        row('Received by / date', (d.people[c.received_by] || 'Unknown') + ' · ' + fmtTs(c.received_at)) +
        row('Opened', c.opened_at ? fmtTs(c.opened_at) : 'Sealed') +
        row('Inspection', insp, true) +
        row('Documents needed for release', needDocs || 'None marked', !!needDocs) +
        (blockers.length ? row('', '<span style="color:#f5c842">Cannot be released yet: ' + esc(blockers.join(', ')) + '.</span>', true) : '') +
        (c.inspection_notes ? row('Inspection notes', c.inspection_notes) : '') +
        (c.notes ? row('Notes', c.notes) : '') +
      '</table>' +
      '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:7px;margin-bottom:14px">' + actions + '</div>' +
      '<div style="font-size:11px;letter-spacing:1px;color:#f5c842;margin:6px 0">SUPPORTING DOCUMENTS</div>' + docHtml +
      '<div style="font-size:11px;letter-spacing:1px;color:#f5c842;margin:12px 0 6px">JOB RESERVATIONS</div>' + allocHtml +
      '<div style="font-size:11px;letter-spacing:1px;color:#f5c842;margin:14px 0 4px">HISTORY</div>' + hist);
  }

  async function reopen(code){ var d = await loadRecord(code); var ov = document.getElementById('ing-record'); if(ov && d) renderRecord(ov, d); else await openRecord(code); }

  // Write one event. The trigger validates and applies it; a refusal comes
  // back as the error, in words meant for the person holding the box.
  async function writeEvent(c, kind, fields){
    var row = Object.assign({ container_id: c.id, kind: kind }, fields || {});
    var rows = checked(await sb().from('ing_events').insert(row).select('id,qty_after,status_after,location_after'), 1, EVENT_LABEL[kind] || kind);
    if(state.tab === 'containers' && document.getElementById('cpg-ingredients') && document.getElementById('ing-body')) renderTab();
    return rows[0];
  }

  // Small form overlays for the scan actions. build() returns the fields,
  // submit(ov) does the write; errors stay in the overlay.
  function actionForm(id, title, html, label, submit){
    var ov = overlay(id, title, 460);
    ovBody(ov, html + '<div style="display:flex;gap:10px;margin-top:14px">' +
      '<button type="button" class="cbtn" data-ing="closeOverlay" style="flex:1;justify-content:center">Cancel</button>' +
      '<button type="button" class="cbtn pri" id="' + id + '-go" style="flex:1;justify-content:center">' + esc(label) + '</button></div>');
    ov.querySelector('#' + id + '-go').addEventListener('click', async function(){
      var b = this; b.disabled = true; ovMsg(ov, '', 'Saving…');
      try { await submit(ov); ov.remove(); }
      catch(e){ b.disabled = false; ovMsg(ov, 'err', errMsg(e)); }
    });
    var first = ov.querySelector('input,select,textarea'); if(first) setTimeout(function(){ try { first.focus(); } catch(e){} }, 50);
    return ov;
  }

  async function withRecord(code, fn){ var d = await loadRecord(code); if(!d) throw new Error('Container ' + code + ' was not found.'); return fn(d); }

  function moveForm(code){
    return withRecord(code, function(d){
      actionForm('ing-move', '📍 MOVE ' + code,
        field('Now at', '<div style="font-size:13px">' + esc(locationName(d.c.location_id) || 'Not assigned') + '</div>') +
        '<div style="height:8px"></div>' + field('Moving to', '<select id="im-loc" style="' + INP + '">' + locationOptions('', 'Choose where it is going…') + '</select>') +
        '<div style="font-size:11.5px;color:#9aa7bd;margin-top:6px">Location missing? Add it on the 📍 Locations tab.</div>' +
        '<div style="height:8px"></div>' + field('Note (optional)', '<input id="im-note" style="' + INP + '">'),
        'Record move', async function(ov){
          var loc = val(ov, '#im-loc'); if(!loc) throw new Error('Choose where it is going.');
          await writeEvent(d.c, 'move', { to_location_id: loc, note: val(ov, '#im-note') || null });
          await reopen(code);
        });
    });
  }

  function useForm(code){
    return withRecord(code, function(d){
      var c = d.c, free = Math.max(num(c.qty_remaining) - openQty(d), 0);
      var opts = d.allocs.filter(function(a){ return num(a.qty_allocated) - num(a.qty_used) > EPS; }).map(function(a){
        var rq = a.req || {};
        return '<option value="' + esc(a.id) + '">' + esc((clientName(rq.client_id) || 'Client') + ' — ' + (projectName(rq.project_id) || 'job') + ' (' + fmtQty(num(a.qty_allocated) - num(a.qty_used), c.unit) + ' reserved)') + '</option>';
      }).join('');
      actionForm('ing-use', '➖ USE FROM ' + code,
        field('For', '<select id="iu-alloc" style="' + INP + '">' + opts +
          '<option value="">Unreserved stock (' + esc(fmtQty(free, c.unit)) + ' free)</option></select>') +
        '<div style="height:8px"></div>' + field('Amount taken (' + c.unit + ')', '<input id="iu-qty" type="number" inputmode="decimal" min="0" step="any" style="' + INP + '">') +
        '<div style="font-size:11.5px;color:#9aa7bd;margin-top:6px">' + esc(fmtQty(c.qty_remaining, c.unit)) + ' left in this container.</div>' +
        '<div style="height:8px"></div>' + field('Note (batch, run, who for)', '<input id="iu-note" style="' + INP + '">'),
        'Record use', async function(ov){
          var q = posNum(val(ov, '#iu-qty')); if(!q) throw new Error('Enter how much was taken.');
          if(q > num(c.qty_remaining) + EPS) throw new Error('Only ' + fmtQty(c.qty_remaining, c.unit) + ' is left.');
          var al = val(ov, '#iu-alloc') || null;
          var ev = await writeEvent(c, 'use', { qty: q, allocation_id: al, note: val(ov, '#iu-note') || null });
          if(ev.status_after === 'depleted') audit('ing_depleted', c.container_code, { ingredient: c.ingredient });
          await reopen(code);
        });
    });
  }

  function countForm(code){
    return withRecord(code, function(d){
      var c = d.c;
      actionForm('ing-count', '🔢 COUNT ' + code,
        field('Counted quantity now (' + c.unit + ')', '<input id="ic-qty" type="number" inputmode="decimal" min="0" step="any" style="' + INP + '" value="' + esc(num(c.qty_remaining)) + '">') +
        '<div style="font-size:11.5px;color:#9aa7bd;margin-top:6px">The record says ' + esc(fmtQty(c.qty_remaining, c.unit)) + '. Enter 0 if it is empty.</div>' +
        '<div style="height:8px"></div>' + field('Reason (required)', '<input id="ic-note" style="' + INP + '" placeholder="e.g. weighed on scale 2, spill, cycle count">'),
        'Save count', async function(ov){
          var raw = val(ov, '#ic-qty'); var q = Number(raw);
          if(raw === '' || !isFinite(q) || q < 0) throw new Error('Enter the counted quantity.');
          var n = val(ov, '#ic-note'); if(!n) throw new Error('Give a reason for the count.');
          await writeEvent(c, 'adjust', { qty: q, note: n });
          audit('ing_count', c.container_code, { from: num(c.qty_remaining), to: q, reason: n });
          await reopen(code);
        });
    });
  }

  function simpleEvent(code, kind, title, label, needNote, notePh){
    return withRecord(code, function(d){
      actionForm('ing-ev', title,
        field(needNote ? 'Reason (required)' : 'Note (optional)', '<input id="ie-note" style="' + INP + '" placeholder="' + esc(notePh || '') + '">'),
        label, async function(ov){
          var n = val(ov, '#ie-note');
          if(needNote && !n) throw new Error('Give a reason.');
          await writeEvent(d.c, kind, { note: n || null });
          if(kind !== 'open') audit('ing_' + kind, d.c.container_code, { ingredient: d.c.ingredient, note: n || null });
          await reopen(code);
        });
    });
  }

  // Receiving checks after the fact (the delivery was put away first, the COA
  // came by email). Only while on hold: the database refuses a change to a
  // released container, and writes every change to the history.
  function inspectForm(code){
    return withRecord(code, function(d){
      var c = d.c;
      actionForm('ing-inspect', '☑ RECEIVING CHECKS ' + code,
        '<div style="font-size:12px;color:#9aa7bd;margin-bottom:6px">Pass, fail, or not checked yet. A failed check means reject the container, not release it.</div>' +
        checkRows('iin-', c) +
        '<div style="font-size:11px;letter-spacing:1px;color:#f5c842;margin:12px 0 4px">DOCUMENTS NEEDED BEFORE RELEASE</div>' +
        docReqBoxes('iin-doc-', c.docs_required) +
        '<div style="height:8px"></div>' + field('Inspection notes', '<textarea id="iin-notes" rows="2" style="' + INP + '">' + esc(c.inspection_notes || '') + '</textarea>'),
        'Save checks', async function(ov){
          var patch = { docs_required: docReqVal(ov, 'iin-doc-'), inspection_notes: val(ov, '#iin-notes') || null };
          CHECKS.forEach(function(x){ patch[x[0]] = checkVal(ov, '#iin-' + x[0]); });
          checked(await sb().from('ing_containers').update(patch).eq('id', c.id).select('id'), 1, 'Save checks');
          await reopen(code);
        });
    });
  }

  // ── Reservations ───────────────────────────────────────────
  async function loadOpenLines(clientId){
    var q = sb().from('ing_requirements').select(REQ_COLS + ',allocs:ing_allocations(' + ALLOC_COLS + ',container:ing_containers(status,unit))').order('created_at');
    if(clientId) q = q.eq('client_id', clientId);
    var r = await q;
    if(r.error) throw r.error;
    return (r.data || []).map(function(x){ x.st = lineStatus(x, x.allocs); return x; });
  }

  function reserveForm(code){
    return withRecord(code, async function(d){
      var c = d.c;
      var lines = (await loadOpenLines(c.client_id || null)).filter(function(x){
        return sameIngredient(x.ingredient, c.ingredient) &&
          UNITS[x.unit] && UNITS[c.unit] && UNITS[x.unit].dim === UNITS[c.unit].dim &&
          !d.allocs.some(function(a){ return a.requirement_id === x.id; }) && x.st.short > EPS;
      });
      var free = Math.max(num(c.qty_remaining) - openQty(d), 0);
      if(!lines.length){
        var o = overlay('ing-reserve', '🔖 RESERVE ' + code, 460);
        ovBody(o, note('', c.client_id
          ? 'No open job line for ' + (clientName(c.client_id) || 'this client') + ' needs more ' + c.ingredient + '. Add the ingredient to the job on the Job dashboard first, under the same name.'
          : 'No open job line needs more ' + c.ingredient + '. Add the ingredient to a job on the Job dashboard first, under the same name.'));
        return;
      }
      actionForm('ing-reserve', '🔖 RESERVE ' + code,
        field('Job line', '<select id="irv-line" style="' + INP + '">' + lines.map(function(x){
          var shortC = convert(x.st.short, x.unit, c.unit);
          return '<option value="' + esc(x.id) + '" data-short="' + esc(shortC == null ? '' : Math.round(shortC * 1000) / 1000) + '">' +
            esc((clientName(x.client_id) || 'Client') + ' — ' + (projectName(x.project_id) || 'job') + ': ' + x.ingredient + ' (still needs ' + fmtQty(x.st.short, x.unit) + ')') + '</option>';
        }).join('') + '</select>') +
        '<div style="height:8px"></div>' + field('Amount to reserve (' + c.unit + ')', '<input id="irv-qty" type="number" inputmode="decimal" min="0" step="any" style="' + INP + '">') +
        '<div style="font-size:11.5px;color:#9aa7bd;margin-top:6px">' + esc(fmtQty(free, c.unit)) + ' of this container is not reserved.</div>',
        'Reserve', async function(ov){
          var q = posNum(val(ov, '#irv-qty')); if(!q) throw new Error('Enter how much to reserve.');
          if(q > free + EPS) throw new Error('Only ' + fmtQty(free, c.unit) + ' is free in this container.');
          checked(await sb().from('ing_allocations').insert({ container_id: c.id, requirement_id: val(ov, '#irv-line'), qty_allocated: q }).select('id'), 1, 'Reserve');
          await reopen(code);
        });
      var sel = document.getElementById('irv-line'), qi = document.getElementById('irv-qty');
      var fill = function(){ var o2 = sel.options[sel.selectedIndex]; var s = Number(o2 && o2.getAttribute('data-short')); if(isFinite(s) && s > 0) qi.value = String(Math.min(s, free)); };
      if(sel && qi){ sel.addEventListener('change', fill); fill(); }
    });
  }

  function editAlloc(id, code){
    return withRecord(code, function(d){
      var a = byId(d.allocs, id); if(!a) throw new Error('Reservation not found.');
      var c = d.c, maxA = num(a.qty_allocated) + Math.max(num(c.qty_remaining) - openQty(d), 0);
      actionForm('ing-ealloc', '✏️ RESERVATION',
        field('Reserved (' + c.unit + ')', '<input id="ia-qty" type="number" inputmode="decimal" min="0" step="any" style="' + INP + '" value="' + esc(num(a.qty_allocated)) + '">') +
        '<div style="font-size:11.5px;color:#9aa7bd;margin-top:6px">At least ' + esc(fmtQty(a.qty_used, c.unit)) + ' (already used), at most ' + esc(fmtQty(maxA, c.unit)) + '.</div>',
        'Save', async function(ov){
          var raw = val(ov, '#ia-qty'), q = Number(raw);
          if(raw === '' || !isFinite(q) || q < num(a.qty_used) - EPS) throw new Error('Cannot go below what was already used.');
          checked(await sb().from('ing_allocations').update({ qty_allocated: q }).eq('id', id).select('id'), 1, 'Reservation');
          await reopen(code);
        });
    });
  }

  async function dropAlloc(id, code){
    if(!confirm('Remove this reservation? The stock becomes free again.')) return;
    checked(await sb().from('ing_allocations').delete().eq('id', id).select('id'), 1, 'Remove reservation');
    await reopen(code);
  }

  // ── Details and documents ──────────────────────────────────
  function editForm(code){
    return withRecord(code, function(d){
      var c = d.c;
      var jobSel = c.client_id
        ? field('Job', '<select id="ix-job" style="' + INP + '">' + projectOptions(c.client_id, c.project_id) + '</select>')
        : '';
      actionForm('ing-edit', '✏️ ' + code,
        grid(
          field('Ingredient', '<input id="ix-ing" style="' + INP + '" value="' + esc(c.ingredient) + '">', true) +
          jobSel +
          field('Contents', '<input id="ix-contents" style="' + INP + '" value="' + esc(c.contents || '') + '">') +
          field('Supplier', '<input id="ix-sup" style="' + INP + '" value="' + esc(c.supplier || '') + '">') +
          field('Supplier item code', '<input id="ix-supcode" style="' + INP + '" value="' + esc(c.supplier_item_code || '') + '">') +
          field('Supplier lot', '<input id="ix-lot" style="' + INP + '" value="' + esc(c.supplier_lot || '') + '">') +
          field('Expiration date', '<input id="ix-exp" type="date" style="' + INP + '" value="' + esc(c.expiry_date || '') + '">') +
          field('Retest date', '<input id="ix-ret" type="date" style="' + INP + '" value="' + esc(c.retest_date || '') + '">') +
          field('Notes', '<textarea id="ix-notes" rows="2" style="' + INP + '">' + esc(c.notes || '') + '</textarea>', true)
        ) + '<div style="font-size:11.5px;color:#9aa7bd;margin-top:6px">Owner, unit and received quantity are fixed once received. If they are wrong, discard this record and receive it again. The ingredient cannot be renamed while the container is reserved for a job.</div>',
        'Save', async function(ov){
          var ing = val(ov, '#ix-ing'); if(!ing) throw new Error('Ingredient is required.');
          var patch = {
            ingredient: ing, contents: val(ov, '#ix-contents') || null, supplier: val(ov, '#ix-sup') || null,
            supplier_item_code: val(ov, '#ix-supcode') || null, supplier_lot: val(ov, '#ix-lot') || null,
            expiry_date: val(ov, '#ix-exp') || null, retest_date: val(ov, '#ix-ret') || null, notes: val(ov, '#ix-notes') || null
          };
          if(c.client_id) patch.project_id = val(ov, '#ix-job') || null;
          checked(await sb().from('ing_containers').update(patch).eq('id', c.id).select('id'), 1, 'Save details');
          await reopen(code);
        });
    });
  }

  async function uploadDoc(containerId, file){
    if(file.size > 25 * 1024 * 1024) throw new Error(file.name + ' is over 25 MB.');
    var safe = String(file.name || 'document').replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80);
    var path = 'containers/' + containerId + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 7) + '-' + safe;
    var up = await sb().storage.from('ingredient-docs').upload(path, file, { upsert: false, contentType: file.type || 'application/octet-stream' });
    if(up.error) throw up.error;
    return { path: path, filename: String(file.name || '').slice(0, 200) };
  }

  function attachForm(code){
    return withRecord(code, function(d){
      actionForm('ing-attach', '📎 ATTACH TO ' + code,
        field('What is it', '<select id="iat-kind" style="' + INP + '">' + Object.keys(DOC_LABEL).map(function(k){ return '<option value="' + k + '">' + esc(DOC_LABEL[k]) + '</option>'; }).join('') + '</select>') +
        '<div style="height:8px"></div>' + field('Photo or PDF', '<input id="iat-file" type="file" accept="image/*,application/pdf" style="' + INP + '">'),
        'Upload', async function(ov){
          var f = ov.querySelector('#iat-file').files[0]; if(!f) throw new Error('Choose a file or take a photo.');
          var u = await uploadDoc(d.c.id, f);
          checked(await sb().from('ing_documents').insert({ container_id: d.c.id, kind: val(ov, '#iat-kind'), path: u.path, filename: u.filename }).select('id'), 1, 'Attach');
          await reopen(code);
        });
    });
  }

  async function viewDoc(path){
    // Private bucket: a short-lived signed URL, never a public one.
    var r = await sb().storage.from('ingredient-docs').createSignedUrl(path, 300);
    if(r.error) throw r.error;
    window.open(r.data.signedUrl, '_blank', 'noopener');
  }

  // ════════════════════════════════════════════════════════════
  // 3. RECEIVE A DELIVERY
  // ════════════════════════════════════════════════════════════
  async function receiveForm(){
    await loadShared();
    var lines = await loadOpenLines(null);
    var ov = overlay('ing-receive', '+ RECEIVE DELIVERY', 680);
    var sec = function(t){ return '<div style="grid-column:1/-1;font-size:11px;letter-spacing:1px;color:#f5c842;margin-top:6px">' + esc(t) + '</div>'; };
    ovBody(ov,
      '<div style="font-size:12.5px;color:#9aa7bd;margin-bottom:10px">Open the delivery and check it against the packing slip first. One record per physical box, bag, pail or bottle: if three identical boxes arrived, set <b>Identical containers</b> to 3 and each gets its own QR label.</div>' +
      grid(
        sec('WHO IT BELONGS TO') +
        field('Owner', '<select id="ir-owner" style="' + INP + '"><option value="">Choose…</option>' + clientOptions('', true) + '</select>') +
        field('Job', '<select id="ir-job" style="' + INP + '" disabled><option value="">No specific job</option></select>') +
        field('Fills a job line (reserves it)', '<select id="ir-line" style="' + INP + '"><option value="">Do not reserve now</option></select>', true) +
        sec('WHAT ARRIVED') +
        field('Ingredient', '<input id="ir-ing" style="' + INP + '" placeholder="e.g. Allen Mango AF19035" list="ir-ing-list">', true) +
        field('Supplier', '<input id="ir-sup" style="' + INP + '">') +
        field('Supplier item code', '<input id="ir-supcode" style="' + INP + '">') +
        field('Supplier lot (from the label)', '<input id="ir-lot" style="' + INP + '">') +
        field('Contents of each container', '<input id="ir-contents" style="' + INP + '" placeholder="e.g. 2 x 1 kg bottles">') +
        field('Quantity in each container', '<input id="ir-qty" type="number" inputmode="decimal" min="0" step="any" style="' + INP + '">') +
        field('Unit', '<select id="ir-unit" style="' + INP + '">' + unitOptions('kg') + '</select>') +
        field('Identical containers', '<input id="ir-n" type="number" inputmode="numeric" min="1" max="50" step="1" value="1" style="' + INP + '">') +
        field('Expiration date', '<input id="ir-exp" type="date" style="' + INP + '">') +
        field('Retest date', '<input id="ir-ret" type="date" style="' + INP + '">') +
        field('Location', '<select id="ir-loc" style="' + INP + '">' + locationOptions('', 'Assign later') + '</select>') +
        sec('INSPECTION') +
        '<div style="grid-column:1/-1">' + checkRows('ir-', null) + '</div>' +
        field('Inspection notes', '<textarea id="ir-insp" rows="2" style="' + INP + '"></textarea>', true) +
        sec('PHOTOS AND DOCUMENTS') +
        field('Supplier label photo', '<input id="ir-f-label" type="file" accept="image/*,application/pdf" style="' + INP + '">') +
        field('Packing slip', '<input id="ir-f-slip" type="file" accept="image/*,application/pdf" style="' + INP + '">') +
        field('COA', '<input id="ir-f-coa" type="file" accept="image/*,application/pdf" style="' + INP + '">') +
        '<div style="grid-column:1/-1;font-size:12.5px;margin-top:4px">Required before release:<br>' + docReqBoxes('ir-doc-', []) +
        '<div style="font-size:11.5px;color:#9aa7bd">Tick what this ingredient must have on file to be released (for example a COA for a client flavor). It can be attached later.</div></div>'
      ) +
      '<datalist id="ir-ing-list">' + lines.map(function(x){ return x.ingredient; }).filter(function(x, i, a){ return a.indexOf(x) === i; }).map(function(x){ return '<option value="' + esc(x) + '">'; }).join('') + '</datalist>' +
      '<div style="font-size:11.5px;color:#9aa7bd;margin-top:10px">Everything received starts as <b>Received — awaiting release</b>. It can only be released once all three checks are <b>Pass</b> and every document ticked above is attached.</div>' +
      '<div style="display:flex;gap:10px;margin-top:14px"><button type="button" class="cbtn" data-ing="closeOverlay" style="flex:1;justify-content:center">Cancel</button>' +
      '<button type="button" class="cbtn pri" id="ir-save" style="flex:2;justify-content:center">Save and print labels</button></div>');

    var ownerSel = ov.querySelector('#ir-owner'), jobSel = ov.querySelector('#ir-job'), lineSel = ov.querySelector('#ir-line');
    var ingIn = ov.querySelector('#ir-ing');
    function refreshLines(){
      var owner = ownerSel.value, job = jobSel.value, typed = ingKey(ingIn.value), keep = lineSel.value;
      var opts = lines.filter(function(x){
        if(x.st.short <= EPS) return false;
        // Only lines for the ingredient typed (any line until something is typed).
        if(typed && !sameIngredient(x.ingredient, ingIn.value)) return false;
        if(owner && owner !== '__gl__' && x.client_id !== owner) return false;
        if(job && x.project_id !== job) return false;
        return true;
      });
      putHtml(lineSel, '<option value="">Do not reserve now</option>' + opts.map(function(x){
        return '<option value="' + esc(x.id) + '">' + esc((clientName(x.client_id) || 'Client') + ' — ' + (projectName(x.project_id) || 'job') + ': ' + x.ingredient + ' (needs ' + fmtQty(x.st.short, x.unit) + ')') + '</option>';
      }).join(''));
      if(keep && opts.some(function(x){ return x.id === keep; })) lineSel.value = keep;
    }
    ingIn.addEventListener('input', refreshLines);
    ownerSel.addEventListener('change', function(){
      var o = ownerSel.value;
      jobSel.disabled = !o || o === '__gl__';
      putHtml(jobSel, (!o || o === '__gl__') ? '<option value="">No specific job (shared stock is reserved per job)</option>' : projectOptions(o, ''));
      refreshLines();
    });
    jobSel.addEventListener('change', refreshLines);
    lineSel.addEventListener('change', function(){
      var x = byId(lines, lineSel.value); if(!x) return;
      if(!ingIn.value) ingIn.value = x.ingredient;
      if(ownerSel.value && ownerSel.value !== '__gl__' && !jobSel.value){ jobSel.value = x.project_id; }
      var u = ov.querySelector('#ir-unit'); if(UNITS[x.unit] && UNITS[u.value] && UNITS[u.value].dim !== UNITS[x.unit].dim) u.value = x.unit;
    });
    refreshLines();

    ov.querySelector('#ir-save').addEventListener('click', async function(){
      var b = this;
      var owner = ownerSel.value;
      var ing = val(ov, '#ir-ing'), qty = posNum(val(ov, '#ir-qty')), unit = val(ov, '#ir-unit');
      var n = Math.floor(Number(val(ov, '#ir-n')) || 0);
      if(!owner){ ovMsg(ov, 'err', 'Choose who it belongs to: a client, or Good Liquid shared stock.'); return; }
      if(!ing){ ovMsg(ov, 'err', 'Enter the ingredient.'); return; }
      if(!qty){ ovMsg(ov, 'err', 'Enter the quantity in each container.'); return; }
      if(n < 1 || n > 50){ ovMsg(ov, 'err', 'Identical containers must be 1 to 50.'); return; }
      var line = byId(lines, lineSel.value);
      if(line && !sameIngredient(ing, line.ingredient)){ ovMsg(ov, 'err', 'That job line is for ' + line.ingredient + ', not ' + ing + '. Pick the matching line, or do not reserve now.'); return; }
      if(line && convert(1, unit, line.unit) == null){ ovMsg(ov, 'err', 'The job line is measured in ' + line.unit + ' and this in ' + unit + '. Pick a matching unit, or do not reserve now.'); return; }
      var base = {
        ingredient: ing, supplier: val(ov, '#ir-sup') || null, supplier_item_code: val(ov, '#ir-supcode') || null,
        supplier_lot: val(ov, '#ir-lot') || null, expiry_date: val(ov, '#ir-exp') || null, retest_date: val(ov, '#ir-ret') || null,
        client_id: owner === '__gl__' ? null : owner, project_id: (owner !== '__gl__' && jobSel.value) || null,
        contents: val(ov, '#ir-contents') || null, unit: unit, qty_received: qty, location_id: val(ov, '#ir-loc') || null,
        identity_ok: checkVal(ov, '#ir-identity_ok'), packing_slip_ok: checkVal(ov, '#ir-packing_slip_ok'),
        condition_ok: checkVal(ov, '#ir-condition_ok'), docs_required: docReqVal(ov, 'ir-doc-'), inspection_notes: val(ov, '#ir-insp') || null
      };
      var files = [['label_photo', '#ir-f-label'], ['packing_slip', '#ir-f-slip'], ['coa', '#ir-f-coa']]
        .map(function(x){ var f = ov.querySelector(x[1]).files[0]; return f ? { kind: x[0], file: f } : null; }).filter(Boolean);
      // A label printer pop-up has to open inside the click, before any await.
      var w = window.open('', '_blank');
      b.disabled = true; ovMsg(ov, '', 'Saving…');
      var made = [], warnings = [];
      try {
        var rows = [];
        for(var i = 0; i < n; i++) rows.push(Object.assign({}, base));
        made = checked(await sb().from('ing_containers').insert(rows).select(CONTAINER_COLS), n, 'Receive');
        audit('ing_received', made.map(function(m){ return m.container_code; }).join(','), { ingredient: ing, containers: n, qty_each: qty, unit: unit });
      } catch(e){
        if(w) w.close();
        b.disabled = false; ovMsg(ov, 'err', 'Nothing was saved: ' + errMsg(e)); return;
      }
      // The containers exist now. Anything below that fails is reported but
      // does not undo them: each step can be finished from the record.
      try {
        if(files.length){
          for(var fi = 0; fi < files.length; fi++){
            var up = await uploadDoc(made[0].id, files[fi].file);
            checked(await sb().from('ing_documents').insert(made.map(function(m){
              return { container_id: m.id, kind: files[fi].kind, path: up.path, filename: up.filename };
            })).select('id'), made.length, 'Attach ' + DOC_LABEL[files[fi].kind]);
          }
        }
      } catch(e){ warnings.push('Documents: ' + errMsg(e) + '. Attach them from each record.'); }
      if(line){
        try {
          var need = convert(line.st.short, line.unit, unit);
          for(var k = 0; k < made.length && need > EPS; k++){
            var take = Math.min(num(made[k].qty_received), need);
            checked(await sb().from('ing_allocations').insert({ container_id: made[k].id, requirement_id: line.id, qty_allocated: Math.round(take * 1000) / 1000 }).select('id'), 1, 'Reserve');
            need -= take;
          }
        } catch(e){ warnings.push('Reserving for the job: ' + errMsg(e) + '. Reserve it from the record.'); }
      }
      try { await printLabels(made, w, 'std'); }
      catch(e){ warnings.push('Labels: ' + errMsg(e) + '. Print them from each record.'); }
      ovBody(ov,
        note('ok', 'Received ' + made.length + ' container' + (made.length === 1 ? '' : 's') + ': ' + made.map(function(m){ return m.container_code; }).join(', ')) +
        warnings.map(function(x){ return note('warn', x); }).join('') +
        '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-top:10px">' +
          made.map(function(m){ return btn('open', '🫙 ' + m.container_code, { arg: m.container_code }); }).join('') +
          btn('labelSet', '🖨 Labels again (4 x 2 in)', { arg: made.map(function(m){ return m.container_code; }).join(','), arg2: 'std' }) +
          btn('labelSet', '🖨 Small labels (2.25 x 1.25 in)', { arg: made.map(function(m){ return m.container_code; }).join(','), arg2: 'small' }) +
          btn('receive', '+ Receive another') +
        '</div>');
      ovMsg(ov, '', '');
      if(state.tab === 'containers') renderTab();
    });
  }

  // ════════════════════════════════════════════════════════════
  // 4. QR LABELS
  // ════════════════════════════════════════════════════════════
  var qrLoading = null;
  function ensureQr(){
    if(typeof window.qrcode === 'function') return Promise.resolve(window.qrcode);
    if(qrLoading) return qrLoading;
    qrLoading = new Promise(function(resolve, reject){
      var s = document.createElement('script');
      s.src = QR_SRC;
      s.integrity = QR_SRI;
      s.crossOrigin = 'anonymous';
      s.referrerPolicy = 'no-referrer';
      s.async = true;
      s.onload = function(){ typeof window.qrcode === 'function' ? resolve(window.qrcode) : reject(new Error('QR library did not load')); };
      s.onerror = function(){ qrLoading = null; reject(new Error('QR library could not load (offline or blocked)')); };
      document.head.appendChild(s);
    });
    return qrLoading;
  }

  // QR as an SVG built from the module matrix: one path, no library markup.
  function qrSvg(qrcode, text){
    var qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    var n = qr.getModuleCount(), q = 4, size = n + q * 2, d = '';
    for(var r = 0; r < n; r++){
      for(var c = 0; c < n; c++){
        if(qr.isDark(r, c)) d += 'M' + (c + q) + ' ' + (r + q) + 'h1v1h-1z';
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + ' ' + size + '" shape-rendering="crispEdges">' +
      '<rect width="' + size + '" height="' + size + '" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
  }

  // One label: QR + what a person needs without a phone. The quantity printed
  // is what was RECEIVED; the live remaining quantity is behind the QR.
  function labelHtml(c, svg, size){
    var exp = c.expiry_date ? 'Exp ' + fmtDate(c.expiry_date) : (c.retest_date ? 'Retest ' + fmtDate(c.retest_date) : '');
    return '<div class="lbl lbl-' + (size === 'small' ? 'small' : 'std') + '">' +
      '<div class="qr">' + svg + '</div>' +
      '<div class="tx">' +
        '<div class="code">' + esc(c.container_code) + '</div>' +
        '<div class="ing">' + esc(c.ingredient) + '</div>' +
        '<div class="own">' + esc(ownerText(c)) + '</div>' +
        '<div class="qty">' + esc(fmtQty(c.qty_received, c.unit)) + (c.contents ? ' · ' + esc(c.contents) : '') + '</div>' +
        '<div class="meta">' + esc([c.supplier_lot ? 'Lot ' + c.supplier_lot : '', exp, 'Rcvd ' + fmtDate(String(c.received_at || '').slice(0, 10))].filter(Boolean).join(' · ')) + '</div>' +
        (c.status === 'hold' ? '<div class="hold">ON HOLD UNTIL RELEASED IN CRM</div>' : '') +
      '</div></div>';
  }

  async function printLabels(containers, w, size){
    if(!w) throw new Error('Pop-up blocked. Allow pop-ups for this site to print labels.');
    var qrcode = await ensureQr();
    var body = containers.map(function(c){ return labelHtml(c, qrSvg(qrcode, deepLink(c.container_code)), size); }).join('');
    w.document.open();
    w.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Labels ' + esc(containers.map(function(c){ return c.container_code; }).join(' ')) + '</title>' +
      '<link rel="stylesheet" href="' + location.origin + '/gl-print-ing-label.css"></head><body>' +
      '<div class="no-print"><button class="go" data-gl-action="print">🖨 Print</button><button data-gl-action="close">Close</button>' +
      containers.length + ' label' + (containers.length === 1 ? '' : 's') + ' · ' + (size === 'small' ? '2.25 x 1.25 in' : '4 x 2 in') +
      '. In the print dialog pick the label printer, set margins to None and scale to 100%. Keep the supplier label visible.</div>' +
      '<div class="sheet">' + body + '</div></body></html>');
    w.document.close();
    if(typeof window.glBindPopupControls === 'function') window.glBindPopupControls(w);
    // Recorded as history so the record shows when its label was (re)printed.
    for(var i = 0; i < containers.length; i++){
      // A missed history line must not block printing, but it is not silent.
      try {
        checked(await sb().from('ing_events').insert({ container_id: containers[i].id, kind: 'label', note: size === 'small' ? 'small label' : null }).select('id'), 1, 'Label history');
      } catch(e){ console.warn('[ingredients] label history not recorded for ' + containers[i].container_code + ': ' + errMsg(e)); }
    }
  }

  async function labelFor(codes, size){
    var w = window.open('', '_blank');
    try {
      await loadShared();
      var r = await sb().from('ing_containers').select(CONTAINER_COLS).in('container_code', codes);
      if(r.error) throw r.error;
      var rows = (r.data || []).sort(function(a, b){ return codes.indexOf(a.container_code) - codes.indexOf(b.container_code); });
      if(!rows.length) throw new Error('Container not found.');
      await printLabels(rows, w, size);
    } catch(e){ if(w) w.close(); throw e; }
  }

  function labelChoice(code){
    var ov = overlay('ing-labelsize', '🖨 LABEL ' + code, 420);
    ovBody(ov, '<div style="font-size:12.5px;color:#9aa7bd;margin-bottom:10px">Pick the label stock loaded in the printer. The QR always opens the live record, so reprinting is only needed if a label is damaged.</div>' +
      '<div style="display:grid;gap:8px">' + btn('labelSet', '4 x 2 in (standard)', { arg: code, arg2: 'std', pri: true }) + btn('labelSet', '2.25 x 1.25 in (small bottles)', { arg: code, arg2: 'small' }) + '</div>');
  }

  // ════════════════════════════════════════════════════════════
  // 5. JOB DASHBOARD
  // ════════════════════════════════════════════════════════════
  async function renderJobs(){
    var lines = await loadOpenLines(state.jobClient || null);
    var byProject = {};
    lines.forEach(function(x){ (byProject[x.project_id] = byProject[x.project_id] || []).push(x); });
    var projects = state.projects.filter(function(p){
      return (!state.jobClient || p.client_id === state.jobClient) && (byProject[p.id] || state.jobClient);
    });
    var counts = {};
    lines.forEach(function(x){ counts[x.st.status] = (counts[x.st.status] || 0) + 1; });
    var head =
      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:4px 0 12px">' +
        '<select id="ing-jobclient" style="' + INP + ';width:auto;min-width:220px"><option value="">Jobs with ingredient lines</option>' + clientOptions(state.jobClient, false) + '</select>' +
        btn('addLine', '+ Add ingredient to a job', { pri: true }) +
        '<div style="margin-left:auto;display:flex;gap:6px;flex-wrap:wrap">' + ['needed','ordered','partial','hold','available','depleted'].map(function(k){
          return counts[k] ? badge(k, LINE_LABEL[k] + ': ' + counts[k]) : '';
        }).join('') + '</div>' +
      '</div>' +
      '<div style="font-size:12px;color:#9aa7bd;margin-bottom:10px">Available means released stock reserved for the job covers what it needs. Stock that is on site but not released shows as <b>Received — hold</b>. Shared stock is counted once: what one job reserves, no other job can.</div>';
    if(!projects.length){
      setBody(head + note('', state.jobClient ? 'This client has no live jobs. Create the project on the Project Tracker first.' : 'No job has ingredient lines yet. Use + Add ingredient to a job.'));
      wireJobClient(); return;
    }
    setBody(head + projects.map(function(p){
      var ls = byProject[p.id] || [];
      return '<div style="background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.07);border-radius:12px;padding:12px 14px;margin-bottom:12px">' +
        '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">' +
          '<div style="font-weight:700;font-size:14px">' + esc(clientName(p.client_id)) + ' — ' + esc(p.name || p.product_name || 'Job') + '</div>' +
          (p.status && p.status !== 'active' ? badge('needed', p.status) : '') +
          '<div style="margin-left:auto">' + btn('addLine', '+ Ingredient', { arg: p.id, style: 'padding:5px 10px;font-size:12px' }) + '</div>' +
        '</div>' +
        (ls.length ? '<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12.5px">' +
          '<thead><tr style="color:#9aa7bd;text-align:left;font-size:11px"><th style="padding:6px">Ingredient</th><th style="padding:6px;text-align:right">Required</th>' +
          '<th style="padding:6px;text-align:right">Received</th><th style="padding:6px;text-align:right">Used</th><th style="padding:6px;text-align:right">Available</th>' +
          '<th style="padding:6px;text-align:right">On hold</th><th style="padding:6px">Status</th><th style="padding:6px"></th></tr></thead><tbody>' +
          ls.map(function(x){
            var s = x.st;
            var sub = [];
            if(x.order_status === 'ordered' && (x.po_number || x.expected_date || x.supplier)) sub.push([x.supplier, x.po_number ? 'PO ' + x.po_number : '', x.expected_date ? 'due ' + fmtDate(x.expected_date) : ''].filter(Boolean).join(' · '));
            if(s.short > EPS && s.received > EPS) sub.push('short ' + fmtQty(s.short, x.unit));
            if(s.mismatched) sub.push(s.mismatched + ' reservation(s) in an incompatible unit');
            return '<tr style="border-top:1px solid rgba(255,255,255,.06)">' +
              '<td style="padding:7px 6px">' + esc(x.ingredient) + (sub.length ? '<div style="font-size:11px;color:#9aa7bd">' + esc(sub.join(' · ')) + '</div>' : '') + '</td>' +
              '<td style="padding:7px 6px;text-align:right;white-space:nowrap">' + esc(fmtQty(s.required, x.unit)) + '</td>' +
              '<td style="padding:7px 6px;text-align:right;white-space:nowrap">' + esc(fmtQty(s.received, x.unit)) + '</td>' +
              '<td style="padding:7px 6px;text-align:right;white-space:nowrap">' + esc(fmtQty(s.used, x.unit)) + '</td>' +
              '<td style="padding:7px 6px;text-align:right;white-space:nowrap;color:#5fcf9e">' + esc(fmtQty(s.available, x.unit)) + '</td>' +
              '<td style="padding:7px 6px;text-align:right;white-space:nowrap;color:#f0a35e">' + esc(fmtQty(s.hold, x.unit)) + '</td>' +
              '<td style="padding:7px 6px">' + badge(s.status, LINE_LABEL[s.status]) + '</td>' +
              '<td style="padding:7px 6px;white-space:nowrap">' + btn('lineStock', '🫙', { arg: x.id, style: 'padding:4px 8px' }) + ' ' + btn('editLine', '✏️', { arg: x.id, style: 'padding:4px 8px' }) + '</td>' +
            '</tr>';
          }).join('') + '</tbody></table></div>'
          : '<div style="font-size:12px;color:#9aa7bd">No ingredients listed for this job.</div>') +
      '</div>';
    }).join(''));
    wireJobClient();
  }
  function wireJobClient(){
    var s = document.getElementById('ing-jobclient');
    if(s) s.addEventListener('change', function(){ state.jobClient = s.value; renderTab(); });
  }

  async function lineForm(lineId, projectId){
    await loadShared();
    var x = null;
    if(lineId){
      var r = await sb().from('ing_requirements').select(REQ_COLS + ',allocs:ing_allocations(id)').eq('id', lineId).limit(1);
      if(r.error) throw r.error;
      x = (r.data || [])[0]; if(!x) throw new Error('Job line not found.');
    }
    var p = byId(state.projects, x ? x.project_id : projectId);
    var clientSel = p ? p.client_id : state.jobClient;
    var jobPick = x || p ? '<div style="font-size:13px;margin-bottom:8px"><b>' + esc(clientName((x || p).client_id)) + ' — ' + esc(projectName((x || p).project_id || (p && p.id))) + '</b></div>'
      : grid(field('Client', '<select id="il-client" style="' + INP + '"><option value="">Choose…</option>' + clientOptions(clientSel, false) + '</select>') +
             field('Job', '<select id="il-job" style="' + INP + '">' + projectOptions(clientSel, '', 'Choose a job…') + '</select>')) + '<div style="height:8px"></div>';
    var ov = actionForm('ing-line', x ? '✏️ JOB INGREDIENT' : '+ INGREDIENT FOR A JOB',
      jobPick + grid(
        field('Ingredient', '<input id="il-ing" style="' + INP + '" value="' + esc(x ? x.ingredient : '') + '">', true) +
        field('Required quantity', '<input id="il-qty" type="number" inputmode="decimal" min="0" step="any" style="' + INP + '" value="' + esc(x ? num(x.required_qty) : '') + '">') +
        field('Unit', '<select id="il-unit" style="' + INP + '">' + unitOptions(x ? x.unit : 'kg') + '</select>') +
        field('Order status (before it arrives)', '<select id="il-status" style="' + INP + '"><option value="needed"' + (x && x.order_status === 'ordered' ? '' : ' selected') + '>Needed — not yet ordered</option><option value="ordered"' + (x && x.order_status === 'ordered' ? ' selected' : '') + '>Ordered — awaiting arrival</option></select>', true) +
        field('Supplier', '<input id="il-sup" style="' + INP + '" value="' + esc(x ? x.supplier || '' : '') + '">') +
        field('PO number', '<input id="il-po" style="' + INP + '" value="' + esc(x ? x.po_number || '' : '') + '">') +
        field('Expected', '<input id="il-exp" type="date" style="' + INP + '" value="' + esc(x ? x.expected_date || '' : '') + '">') +
        field('Notes', '<input id="il-notes" style="' + INP + '" value="' + esc(x ? x.notes || '' : '') + '">', true)
      ) + (x && (x.allocs || []).length ? '<div style="font-size:11.5px;color:#9aa7bd;margin-top:8px">Stock is reserved for this line, so its ingredient and unit cannot change until those reservations are removed.</div>' : '') +
      (x && !(x.allocs || []).length ? '<div style="margin-top:10px">' + btn('deleteLine', '🗑 Remove this line', { arg: x.id, style: 'width:100%' }) + '</div>' : ''),
      x ? 'Save' : 'Add', async function(ov2){
        var ing = val(ov2, '#il-ing'), q = posNum(val(ov2, '#il-qty'));
        if(!ing) throw new Error('Enter the ingredient.');
        if(!q) throw new Error('Enter the required quantity.');
        var row = { ingredient: ing, required_qty: q, unit: val(ov2, '#il-unit'), order_status: val(ov2, '#il-status'),
          supplier: val(ov2, '#il-sup') || null, po_number: val(ov2, '#il-po') || null, expected_date: val(ov2, '#il-exp') || null, notes: val(ov2, '#il-notes') || null };
        if(x){
          checked(await sb().from('ing_requirements').update(row).eq('id', x.id).select('id'), 1, 'Save');
        } else {
          var job = p ? p : byId(state.projects, val(ov2, '#il-job'));
          if(!job) throw new Error('Choose the job.');
          row.project_id = job.id; row.client_id = job.client_id;
          checked(await sb().from('ing_requirements').insert(row).select('id'), 1, 'Add');
        }
        if(state.tab === 'jobs') renderTab();
      });
    var cs = ov.querySelector('#il-client'), js = ov.querySelector('#il-job');
    if(cs && js) cs.addEventListener('change', function(){ putHtml(js, projectOptions(cs.value, '', 'Choose a job…')); });
  }

  async function deleteLine(id){
    if(!confirm('Remove this ingredient from the job?')) return;
    checked(await sb().from('ing_requirements').delete().eq('id', id).select('id'), 1, 'Remove');
    closeOv('ing-line');
    if(state.tab === 'jobs') renderTab();
  }

  // Containers reserved for a line, and candidates to reserve from.
  async function lineStock(id){
    await loadShared();
    var r = await sb().from('ing_requirements').select(REQ_COLS + ',allocs:ing_allocations(' + ALLOC_COLS + ',container:ing_containers(id,container_code,status,unit,qty_remaining,location_id,ingredient,client_id))').eq('id', id).limit(1);
    if(r.error) throw r.error;
    var x = (r.data || [])[0]; if(!x) throw new Error('Job line not found.');
    var st = lineStatus(x, x.allocs);
    var dim = UNITS[x.unit] ? UNITS[x.unit].dim : null;
    var cand = await sb().from('ing_containers').select(CONTAINER_COLS).in('status', ['hold','available'])
      .or('client_id.is.null,client_id.eq.' + x.client_id).eq('ingredient_key', x.ingredient_key || ingKey(x.ingredient)).limit(50);
    if(cand.error) throw cand.error;
    var have = (x.allocs || []).map(function(a){ return a.container_id; });
    var cands = (cand.data || []).filter(function(c){ return have.indexOf(c.id) === -1 && UNITS[c.unit] && UNITS[c.unit].dim === dim; });
    var ov = overlay('ing-linestock', '🫙 ' + x.ingredient, 620);
    ovBody(ov,
      '<div style="font-size:13px;margin-bottom:8px">' + esc(clientName(x.client_id)) + ' — ' + esc(projectName(x.project_id)) + ' · needs ' + esc(fmtQty(x.required_qty, x.unit)) + ' ' + badge(st.status, LINE_LABEL[st.status]) + '</div>' +
      '<div style="font-size:11px;letter-spacing:1px;color:#f5c842;margin:8px 0 6px">RESERVED CONTAINERS</div>' +
      ((x.allocs || []).length ? x.allocs.map(function(a){
        var c = a.container || {};
        return '<div data-ing="open" data-arg="' + esc(c.container_code) + '" style="padding:8px 10px;border-radius:8px;background:rgba(255,255,255,.04);margin-bottom:5px;cursor:pointer;font-size:12.5px">' +
          '<b style="font-family:monospace;color:var(--teal)">' + esc(c.container_code) + '</b> · ' + esc(c.ingredient) + ' · reserved ' + esc(fmtQty(a.qty_allocated, c.unit)) + ', used ' + esc(fmtQty(a.qty_used, c.unit)) +
          ' · ' + esc(locationName(c.location_id) || 'no location') + ' ' + badge(c.status, STATUS_LABEL[c.status]) + '</div>';
      }).join('') : '<div style="font-size:12px;color:#9aa7bd">Nothing reserved yet.</div>') +
      '<div style="font-size:11px;letter-spacing:1px;color:#f5c842;margin:12px 0 6px">IN STOCK THAT COULD COVER IT</div>' +
      (cands.length ? cands.map(function(c){
        return '<div data-ing="open" data-arg="' + esc(c.container_code) + '" style="padding:8px 10px;border-radius:8px;background:rgba(255,255,255,.04);margin-bottom:5px;cursor:pointer;font-size:12.5px">' +
          '<b style="font-family:monospace;color:var(--teal)">' + esc(c.container_code) + '</b> · ' + esc(c.ingredient) + ' · ' + esc(fmtQty(c.qty_remaining, c.unit)) + ' · ' + esc(c.client_id ? 'client stock' : 'shared stock') +
          ' · ' + esc(locationName(c.location_id) || 'no location') + ' ' + badge(c.status, STATUS_LABEL[c.status]) + '</div>';
      }).join('') + '<div style="font-size:11.5px;color:#9aa7bd;margin-top:6px">Open a container and use 🔖 Reserve for job.</div>'
        : '<div style="font-size:12px;color:#9aa7bd">No container of ' + esc(x.ingredient) + ' on hand. Containers only match a job line with the same ingredient name (case and spacing aside).</div>'));
  }

  // ════════════════════════════════════════════════════════════
  // 6. LOCATIONS
  // ════════════════════════════════════════════════════════════
  function renderLocations(){
    setBody(
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:4px 0 12px">' +
        '<input id="ing-locname" placeholder="e.g. R&D rack B — shelf 2" style="' + INP + ';flex:1;min-width:200px" maxlength="80">' +
        '<select id="ing-lockind" style="' + INP + ';width:auto">' + LOC_KINDS.map(function(k){ return '<option value="' + k + '">' + k + '</option>'; }).join('') + '</select>' +
        btn('addLoc', '+ Add location', { pri: true }) +
      '</div>' +
      (state.locations.length ? state.locations.map(function(l){
        return '<div style="display:flex;gap:8px;align-items:center;padding:8px 10px;border-radius:8px;background:rgba(255,255,255,.03);margin-bottom:5px;font-size:13px' + (l.active ? '' : ';opacity:.5') + '">' +
          '<div style="flex:1"><b>' + esc(l.name) + '</b> <span style="color:#9aa7bd;font-size:11.5px">' + esc(l.kind) + (l.active ? '' : ' · retired') + '</span></div>' +
          btn('renameLoc', '✏️', { arg: l.id, style: 'padding:4px 9px' }) +
          btn('toggleLoc', l.active ? 'Retire' : 'Restore', { arg: l.id, style: 'padding:4px 9px' }) +
        '</div>';
      }).join('') : note('', 'No locations yet. Add every shelf, rack, cooler and pallet position containers can be put in.')) +
      '<div style="font-size:11.5px;color:#9aa7bd;margin-top:8px">A retired location cannot receive new containers; containers already there keep it until they are moved.</div>');
  }

  async function addLoc(){
    var n = val(document, '#ing-locname'); if(!n){ alert('Enter the location name.'); return; }
    checked(await sb().from('ing_locations').insert({ name: n, kind: val(document, '#ing-lockind') || 'shelf' }).select('id'), 1, 'Add location');
    await loadShared(true); renderLocations();
  }
  async function renameLoc(id){
    var l = byId(state.locations, id); if(!l) return;
    var n = prompt('New name for ' + l.name, l.name); if(n == null) return;
    n = n.trim(); if(!n) return;
    checked(await sb().from('ing_locations').update({ name: n }).eq('id', id).select('id'), 1, 'Rename');
    await loadShared(true); renderLocations();
  }
  async function toggleLoc(id){
    var l = byId(state.locations, id); if(!l) return;
    checked(await sb().from('ing_locations').update({ active: !l.active }).eq('id', id).select('id'), 1, 'Update location');
    await loadShared(true); renderLocations();
  }

  // ════════════════════════════════════════════════════════════
  // 7. SCANNING
  // ════════════════════════════════════════════════════════════
  // In-app scanner where the browser has BarcodeDetector (Chrome on Android).
  // Everywhere else the phone's own camera app reads the QR and opens the
  // link, which lands on the record through the deep link below.
  async function scan(){
    if(!('BarcodeDetector' in window) || !navigator.mediaDevices){
      var typed = prompt('This browser cannot scan in-page. Point your phone\'s camera app at the label instead, or type the container ID:');
      if(typed) await find(typed);
      return;
    }
    var ov = document.createElement('div');
    ov.id = 'ing-scan';
    ov.setAttribute('style','position:fixed;inset:0;z-index:9000;background:#000;display:flex;align-items:center;justify-content:center');
    putHtml(ov, '<video autoplay playsinline muted style="max-width:100%;max-height:100%"></video>' +
      '<div style="position:absolute;top:0;left:0;right:0;padding:14px;display:flex;justify-content:space-between;align-items:center;color:#fff;background:linear-gradient(180deg,rgba(0,0,0,.7),transparent)">' +
        '<div style="font-size:14px;font-weight:600">📷 Point at a container label</div>' +
        '<button type="button" style="background:rgba(255,255,255,.15);border:none;color:#fff;font-size:15px;padding:8px 16px;border-radius:6px">✕ Close</button></div>' +
      '<div class="st" style="position:absolute;bottom:30px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,.7);color:#fff;padding:10px 18px;border-radius:8px;font-size:13px">Starting camera…</div>');
    document.body.appendChild(ov);
    var video = ov.querySelector('video'), st = ov.querySelector('.st'), stream = null, running = true;
    function stop(){ running = false; if(stream) stream.getTracks().forEach(function(t){ t.stop(); }); ov.remove(); }
    ov.querySelector('button').addEventListener('click', stop);
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      video.srcObject = stream; await video.play();
    } catch(e){ st.textContent = 'Camera blocked: ' + (e.message || 'denied'); return; }
    var det = new window.BarcodeDetector({ formats: ['qr_code'] });
    st.textContent = 'Scanning…';
    (async function loop(){
      if(!running) return;
      try {
        var codes = await det.detect(video);
        for(var i = 0; i < codes.length; i++){
          var code = parseScan(codes[i].rawValue);
          if(code){ stop(); openRecord(code).catch(function(e){ alert(errMsg(e)); }); return; }
        }
        if(codes.length) st.textContent = 'That QR is not a Good Liquid container label.';
      } catch(e){}
      requestAnimationFrame(loop);
    })();
  }

  // A scanned label opens /?ing=GL-000142. Keep the code across the staff
  // login, then open the page and the record. Nothing happens for anyone who
  // is not signed-in staff, and the portal is never touched.
  function captureDeepLink(){
    try {
      var url = new URL(location.href);
      if(url.searchParams.has('portal')) return null;
      var raw = url.searchParams.get(DEEP_PARAM);
      if(raw != null){
        // Drop the code from the address bar, keeping every other parameter.
        var kept = new URLSearchParams();
        url.searchParams.forEach(function(v, k){ if(k !== DEEP_PARAM) kept.append(k, v); });
        var qs = kept.toString();
        history.replaceState(history.state, '', url.pathname + (qs ? '?' + qs : '') + url.hash);
        var code = parseScan(raw);
        if(code){ sessionStorage.setItem(DEEP_KEY, code); return code; }
      }
      return sessionStorage.getItem(DEEP_KEY);
    } catch(e){ return null; }
  }
  function canOpenPage(){
    var u = window.currentUser;
    if(!u || u.role === 'customer') return false;
    return typeof window.can === 'function' ? window.can(PAGE) : (u.role === 'admin' || u.role === 'sales');
  }
  function serveDeepLink(){
    var code = captureDeepLink();
    if(!code) return;
    var tries = 0;
    (function wait(){
      if(!sessionStorage.getItem(DEEP_KEY)) return;
      if(window.currentUser && window.supa){
        sessionStorage.removeItem(DEEP_KEY);
        if(!canOpenPage()){ alert('Container ' + code + ': your login does not include the Ingredients page.'); return; }
        if(typeof window.cNav === 'function') window.cNav(PAGE, document.getElementById('nav-ingredients'));
        openRecord(code).catch(function(e){ alert(errMsg(e)); });
        return;
      }
      if(++tries > 900) return;           // stop waiting for a login after ~30 min
      setTimeout(wait, 2000);
    })();
  }

  // ════════════════════════════════════════════════════════════
  // Actions (module-private allowlist) + delegated listener
  // ════════════════════════════════════════════════════════════
  var ACTIONS = {
    tab: function(a){ state.tab = a; window.glRenderIngredients(); },
    filter: function(a){ state.filter = a; renderTab(); },
    closeOverlay: function(a, a2, el){ var ov = el.closest('.ing-ov'); if(ov) ov.remove(); },
    find: function(){ return find(val(document, '#ing-find')); },
    scan: function(){ return scan(); },
    receive: function(){ closeOv('ing-receive'); return receiveForm(); },
    open: function(a){ return openRecord(a); },
    move: function(a){ return moveForm(a); },
    use: function(a){ return useForm(a); },
    count: function(a){ return countForm(a); },
    openC: function(a){ return simpleEvent(a, 'open', '✂ OPENED ' + a, 'Record opened', false); },
    inspect: function(a){ return inspectForm(a); },
    release: function(a){ return simpleEvent(a, 'release', '✅ RELEASE ' + a, 'Release for use', false, 'e.g. COA reviewed, matches spec'); },
    hold: function(a){ return simpleEvent(a, 'hold', '⏸ HOLD ' + a, 'Put on hold', false, 'why it is on hold'); },
    reject: function(a){ return simpleEvent(a, 'reject', '⛔ REJECT ' + a, 'Reject', true, 'e.g. COA lot does not match, damaged'); },
    discard: function(a){ return simpleEvent(a, 'discard', '🗑 DISCARD ' + a, 'Discard', true, 'e.g. expired, contaminated, empty bag thrown out'); },
    reserve: function(a){ return reserveForm(a); },
    editAlloc: function(a, a2){ return editAlloc(a, a2); },
    dropAlloc: function(a, a2){ return dropAlloc(a, a2); },
    label: function(a){ labelChoice(a); },
    labelSet: function(a, a2){ closeOv('ing-labelsize'); return labelFor(String(a || '').split(',').filter(Boolean), a2 === 'small' ? 'small' : 'std'); },
    attach: function(a){ return attachForm(a); },
    viewDoc: function(a){ return viewDoc(a); },
    edit: function(a){ return editForm(a); },
    addLine: function(a){ return lineForm(null, a || null); },
    editLine: function(a){ return lineForm(a, null); },
    deleteLine: function(a){ return deleteLine(a); },
    lineStock: function(a){ return lineStock(a); },
    addLoc: function(){ return addLoc(); },
    renameLoc: function(a){ return renameLoc(a); },
    toggleLoc: function(a){ return toggleLoc(a); }
  };

  document.addEventListener('click', function(e){
    var el = e.target && e.target.closest ? e.target.closest('[data-ing]') : null;
    if(!el) return;
    if(!el.closest('#cpg-ingredients') && !el.closest('.ing-ov')) return;
    if(el.disabled) return;
    var fn = ACTIONS[el.getAttribute('data-ing')];
    if(!fn){ console.error('[ingredients] unknown action ' + el.getAttribute('data-ing')); return; }
    e.preventDefault();
    Promise.resolve().then(function(){
      return fn(el.getAttribute('data-arg'), el.getAttribute('data-arg2'), el);
    }).catch(function(err){ alert(errMsg(err)); });
  });

  window.glIngInternals = { ingKey: ingKey, sameIngredient: sameIngredient, releaseBlockers: releaseBlockers, ensureQr: ensureQr, lineStatus: lineStatus, convert: convert, parseScan: parseScan, labelHtml: labelHtml, qrSvg: qrSvg, fmtQty: fmtQty, deepLink: deepLink, QR_SRC: QR_SRC, QR_SRI: QR_SRI };

  function boot(){
    if(window.GL_HOOKS && typeof window.GL_HOOKS.registerNavHook === 'function'){
      window.GL_HOOKS.registerNavHook(function(page){ if(page === PAGE) window.glRenderIngredients(); });
    } else if(window.GL_HOOKS && window.GL_HOOKS._navHooks){
      window.GL_HOOKS._navHooks.push(function(page){ if(page === PAGE) window.glRenderIngredients(); });
    }
    serveDeepLink();
  }
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  console.log('[GL] ingredients module loaded');
}());
