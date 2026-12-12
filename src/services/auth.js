/* auth.js — Supabase client factory, authentication, user management, app settings */
(function(){
  'use strict';

  /* ── Supabase Auth (bcrypt passwords managed by Supabase) ── */
  var _glSupa=null;
  var _GL_SUPA_URL='https://ufjkeqmxwuyhbqyugcgg.supabase.co';
  var _GL_ANON_KEY='sb_publishable_-37mkPw8uLzEJM21T9jJOA_YQRQ7ikB';
  function getSupa(){
    if(_glSupa)return _glSupa;
    // 1. Use already-created client from index.html
    if(window.supa&&window.supa.auth){_glSupa=window.supa;return _glSupa;}
    // 2. Create from the CDN global (self-hosted supabase.min.js)
    if(window.supabase&&typeof window.supabase.createClient==='function'){
      try{
        _glSupa=window.supabase.createClient(_GL_SUPA_URL,_GL_ANON_KEY);
        window.supa=_glSupa;
        return _glSupa;
      }catch(e){console.error('[GL] supabase init failed',e);}
    }
    // 3. Last resort: build a minimal fetch-based client so auth still works
    //    even if the supabase-js bundle failed to parse/execute.
    try{
      var _s={auth:{signInWithPassword:async function(o){
        var r=await fetch(_GL_SUPA_URL+'/auth/v1/token?grant_type=password',{
          method:'POST',headers:{'Content-Type':'application/json','apikey':_GL_ANON_KEY},
          body:JSON.stringify({email:o.email,password:o.password})});
        var j=await r.json();
        if(j.error_code||j.error)return{data:null,error:{message:j.error_description||j.message||'Auth failed'}};
        return{data:{user:j.user,session:j},error:null};
      },signOut:async function(){return{error:null};},
      onAuthStateChange:function(){return{data:{subscription:{unsubscribe:function(){}}}};},
      getSession:async function(){return{data:{session:null},error:null};}},
      from:function(t){
        var _f=[];var _sel='*';var _si=false;
        // Writes aren't supported in this degraded fetch-only fallback; return a
        // chainable thenable that resolves to an error instead of throwing.
        function _wErr(){var w={select:function(){return w;},eq:function(){return w;},maybeSingle:function(){return w;},single:function(){return w;},then:function(res){return Promise.resolve(res({data:null,error:{message:'Offline — Supabase SDK not loaded'}}));}};return w;}
        var q={select:function(c){_sel=c||'*';return q;},
          eq:function(c,v){_f.push(c+'=eq.'+encodeURIComponent(v));return q;},
          is:function(c,v){_f.push(c+'=is.'+v);return q;},
          neq:function(c,v){_f.push(c+'=neq.'+encodeURIComponent(v));return q;},
          gte:function(c,v){_f.push(c+'=gte.'+encodeURIComponent(v));return q;},
          lte:function(c,v){_f.push(c+'=lte.'+encodeURIComponent(v));return q;},
          in:function(c,a){_f.push(c+'=in.('+[].concat(a||[]).map(encodeURIComponent).join(',')+')');return q;},
          or:function(){return q;},order:function(){return q;},limit:function(){return q;},range:function(){return q;},
          insert:function(){return _wErr();},update:function(){return _wErr();},upsert:function(){return _wErr();},delete:function(){return _wErr();},
          maybeSingle:function(){_si=true;return q;},single:function(){_si=true;return q;},
          then:function(res){
            var u=_GL_SUPA_URL+'/rest/v1/'+t+'?select='+encodeURIComponent(_sel)+(_f.length?'&'+_f.join('&'):'');
            var h={'apikey':_GL_ANON_KEY,'Content-Type':'application/json'};
            if(_si)h['Accept']='application/vnd.pgrst.object+json';
            return fetch(u,{headers:h}).then(function(r){return r.json();})
              .then(function(j){return res({data:j,error:null});})
              .catch(function(e){return res({data:null,error:{message:e.message}});});
          }};
        return q;
      },functions:{invoke:async function(){return{data:null,error:{message:'SDK not loaded'}};}},
      storage:{from:function(){return{getPublicUrl:function(p){return{data:{publicUrl:_GL_SUPA_URL+'/storage/v1/object/public/'+p}}}}}}
      };
      _glSupa=_s;window.supa=_s;
      console.warn('[GL] Using fetch-based Supabase fallback — supabase.min.js may not have loaded');
      return _glSupa;
    }catch(fb){console.error('[GL] fallback client failed',fb);}
    return null;
  }

  async function _glFetchProfile(sb,authUser){
    try{
      var r=await sb.from('profiles').select('*').eq('id',authUser.id).maybeSingle();
      // Two different denials. Both refuse the login; only the messages differ,
      // so an outage does not read to the user as "you are not staff".
      if(r.error){console.warn('[GL] profile fetch error',r.error);return {ok:false,reason:'error'};}
      if(!r.data)return {ok:false,reason:'missing'};
      var p=r.data;
      return {ok:true,profile:{
        id:p.id, email:p.email||authUser.email,
        name:p.name||(authUser.email||'').split('@')[0],
        role:p.role||null, status:p.status||null,
        // is_super_user: read from the profile column when it exists
        // (after 20260523000010_super_user_rls_enforcement.sql is applied).
        // glIsSuperUser() falls back to the owner-email check when this
        // is undefined so the UI gate works either way.
        is_super_user: typeof p.is_super_user === 'boolean' ? p.is_super_user : undefined,
        initials:p.initials||(authUser.email||'?').slice(0,2).toUpperCase(),
        color:p.color||'#1a6fff', tc:p.tc||'#fff',
        lastLogin:'Just now'
      }};
    }catch(e){console.error('[GL] profile fetch threw',e);return {ok:false,reason:'error'};}
  }

  /* ── checkPw — Supabase Auth (bcrypt). Falls back to customerLogins only. ── */
  window.checkPw=async function(){
    var eEl=document.getElementById('pw-email'),pEl=document.getElementById('pw-input'),err=document.getElementById('pw-err');
    if(!eEl||!pEl)return;
    var email=eEl.value.trim().toLowerCase(),pw=pEl.value;
    if(err){err.style.display='none';err.textContent='Incorrect email or password.';}
    function showErr(msg){if(err){err.style.display='block';if(msg)err.textContent=msg;}pEl.classList.add('wrong');setTimeout(function(){pEl.classList.remove('wrong');},500);}

    // Customer portal logins (browser-local, not in Supabase Auth)
    if(window.customerLogins){
      var c=window.customerLogins.find(function(x){return x.email.toLowerCase()===email&&x.password===pw;});
      if(c){window.currentPortalUser=c;if(typeof closePw==='function')closePw();if(typeof openCustomerPortal==='function')openCustomerPortal(c);return;}
    }

    var sb=getSupa();
    if(!sb){
      showErr('');
      if(err){err.innerHTML='Connection error. <a href="#" data-gl-action="glReloadPage" data-gl-prevent="" style="color:var(--teal)">Reload page</a> and try again.';err.style.display='block';}
      return;
    }
    try{
      var r=await sb.auth.signInWithPassword({email:email,password:pw});
      if(r.error||!r.data||!r.data.user){showErr();return;}
      // ── Staff identity fails CLOSED ────────────────────────────────────
      // This used to fabricate { role:'sales', status:'active' } whenever the
      // profile lookup came back empty — which happens on a missing row, a
      // failed query OR a thrown exception. Supabase signup is open, so a
      // self-registered stranger reached the CRM shell that way, and a
      // transient 500 promoted anyone who happened to be signing in.
      //
      // The database was never fooled: RLS refuses their queries, which is why
      // the production invariant probe passes. But an authenticated stranger
      // being shown the staff UI contradicts
      // 20260828175051_staff_profile_requires_invite.sql, and "the database
      // will catch it" is exactly the kind of second line of defence that
      // stops being true the moment someone adds a permissive policy.
      //
      // No row, no role, or no active status now means no login. The session
      // is signed out so a refusal cannot leave a half-authenticated tab.
      var fetched=await _glFetchProfile(sb,r.data.user);
      if(!fetched.ok){
        try{ await sb.auth.signOut(); }catch(e){}
        showErr(fetched.reason==='error'
          ? 'Could not verify your account. Try again in a moment.'
          : 'This account is not set up for CRM access.');
        return;
      }
      var profile=fetched.profile;
      // Deny-list, not allow-list, and deliberately so. An allow-list of the
      // staff roles I could find would lock out any role I had not seen, and
      // getting that wrong locks a real person out of their own CRM. What the
      // finding actually requires is that a row EXISTS, is ACTIVE, and carries
      // a role — plus that it is not a portal role, since customer_users is
      // constrained to exactly ('owner','member').
      var PORTAL_ROLES=['owner','member'];
      var roleOk = !!profile.role && PORTAL_ROLES.indexOf(profile.role)===-1;
      if(profile.status!=='active' || !roleOk){
        try{ await sb.auth.signOut(); }catch(e){}
        showErr(profile.status && profile.status!=='active'
          ? 'This account has been disabled.'
          : 'This account is not set up for CRM access.');
        return;
      }
      // Merge into window.users so other UI lookups find the profile
      window.users=window.users||[];
      var idx=window.users.findIndex(function(u){return u.email.toLowerCase()===profile.email.toLowerCase();});
      if(idx>=0)window.users[idx]=Object.assign({},window.users[idx],profile);
      else window.users.unshift(profile);
      window.loginUser(profile);
    }catch(e){
      console.error('[GL] sign-in threw',e);
      showErr('Login service unavailable. Try again.');
    }
  };

  /* ── glSignOut — clear Supabase session and close CRM ── */
  window.glSignOut=async function(){
    var sb=getSupa();
    if(sb){try{await sb.auth.signOut();}catch(e){}}
    window.currentUser=null;
    if(typeof window.exitCRM==='function')window.exitCRM();
  };

  /* ══════════════════════════════════════════════
     APP SETTINGS — Supabase-backed org config
     Replaces per-device localStorage for any setting
     that must be consistent across all staff browsers:
       - SMS notification toggles + phone number
       - CCP (Critical Control Point) limit overrides
       - Compliance task visibility overrides
       - Dropbox Sign template mappings
       - Service package pricing
     Called automatically on login via loginUser().
     Admin writes go through glSaveAppSetting().
  ══════════════════════════════════════════════ */

  /* In-memory cache — refreshed on login and after any write */
  window.GL_APP_SETTINGS = window.GL_APP_SETTINGS || {};

  /* Load all settings rows from Supabase into the cache */
  window.glLoadAppSettings = async function(){
    var sb = getSupa(); if(!sb) return;
    try {
      var r = await sb.from('app_settings').select('key,value');
      if(r.error || !r.data) return;
      r.data.forEach(function(row){
        window.GL_APP_SETTINGS[row.key] = row.value;
      });
      // Bridge legacy localStorage knobs into the DB, once, then drop
      // them. Awaited so the upsert completes before the keys are removed.
      await _bridgeLegacySettings();
    } catch(e){ /* non-fatal — legacy keys are left in place for retry */ }
  };

  /* Get a setting by key (DB cache first, localStorage fallback) */
  window.glGetSetting = function(key, fallback){
    if(key in window.GL_APP_SETTINGS) return window.GL_APP_SETTINGS[key];
    return fallback !== undefined ? fallback : null;
  };

  /* Save a setting to Supabase and update the local cache.
     Returns true ONLY if the row actually changed.

     The `.select('key')` is load-bearing: without it PostgREST returns no rows
     and an RLS rejection arrives as 0 rows with no error, so this returned
     true for a write that never landed. Callers act on that boolean — the CCP
     critical-limits editor reports "saved" or "reset" from it — so a false
     true means the UI claims an FDA limit changed org-wide when it did not.
     The in-memory cache is only updated after the server confirms, so a failed
     save no longer leaves this browser disagreeing with every other one. */
  window.glSaveAppSetting = async function(key, value){
    var sb = getSupa(); if(!sb) return false;
    try {
      var r = await sb.from('app_settings').upsert({key:key,value:value},{onConflict:'key'}).select('key');
      if(r.error){ console.warn('[GL] app_settings save failed',r.error); return false; }
      if(!Array.isArray(r.data) || r.data.length === 0){
        console.warn('[GL] app_settings save affected 0 rows — rejected by RLS?', key);
        return false;
      }
      window.GL_APP_SETTINGS[key] = value;
      return true;
    } catch(e){ console.warn('[GL] app_settings save threw',e); return false; }
  };

  /* A seeded-but-empty default is not a real value. 20260525000001_security_hardening.sql
     seeds app_settings with sign_templates '{}', stripe_pub_key 'null' and
     sentry_dsn 'null'. Those rows load into GL_APP_SETTINGS, so a plain
     `key in GL_APP_SETTINGS` test reports the setting as already migrated and
     skips the localStorage copy — while the cleanup below still deletes it.
     Treat null, '', {} and [] as absent so a real local value still migrates,
     but never overwrite a value an admin actually set. */
  function _isEmptySetting(v){
    if(v == null) return true;
    if(typeof v === 'string') return v === '';
    if(Array.isArray(v)) return v.length === 0;
    if(typeof v === 'object') return Object.keys(v).length === 0;
    return false;
  }

  /* One-time migration: move legacy localStorage settings into the
     app_settings table, then remove the local copies. Runs once per
     browser, guarded by gl_settings_migrated. A real value already in the
     database always wins; a seeded empty default does not. */
  async function _bridgeLegacySettings(){
    /* One-time migration: run exactly once, then never again. */
    if(localStorage.getItem('gl_settings_migrated') === '1') return;
    var map = {
      sms_to:          'gl_sms_to',
      sms_alert_phone: 'gl_sms_alert_phone',
      sms_paid:        'gl_sms_paid',
      sms_won:         'gl_sms_won',
      sms_quote:       'gl_sms_quote',
      sms_tour:        'gl_sms_tour',
      sms_overdue:     'gl_sms_overdue',
      sign_templates:  'gl_sign_templates',
      stripe_pub_key:  'gl_stripe_pub',
      sentry_dsn:      'gl_sentry_dsn'
    };
    var pending = [];
    var unmigrated = [];
    Object.keys(map).forEach(function(settingKey){
      var raw = localStorage.getItem(map[settingKey]);
      if(raw == null) return;
      if(!_isEmptySetting(window.GL_APP_SETTINGS[settingKey])){
        /* The database already holds a real value an admin set. It wins, and
           the stale local copy is safe to drop. */
        return;
      }
      var val;
      try { val = JSON.parse(raw); }
      catch(e){ val = raw; }
      if(_isEmptySetting(val)){ return; }   /* nothing worth migrating */
      window.GL_APP_SETTINGS[settingKey] = val;
      pending.push({ key: settingKey, value: val });
      unmigrated.push(map[settingKey]);
    });
    /* Persist to Supabase BEFORE deleting the legacy keys. These values
       exist only in localStorage — the bridge above copies them into an
       in-memory cache that is discarded on reload. Deleting first would
       destroy the only copy (standard §4). Abort the cleanup on any
       failure and leave localStorage intact so the migration retries. */
    if(pending.length){
      var sb = getSupa(); if(!sb) return;
      try {
        var r = await sb.from('app_settings').upsert(pending, {onConflict:'key'});
        if(r.error){ console.warn('[GL] settings migration failed, keeping localStorage', r.error); return; }
      } catch(e){ console.warn('[GL] settings migration threw, keeping localStorage', e); return; }
    }
    /* Safe now: the authoritative copy is in the database. */
    Object.keys(map).forEach(function(k){ localStorage.removeItem(map[k]); });
    localStorage.removeItem('gl_supabase_key');
    localStorage.setItem('gl_settings_migrated', '1');
  }

  /* Hook into loginUser so settings load immediately on auth */
  window.GL_HOOKS.registerLoginHook(function(){ window.glLoadAppSettings(); });

  /* ══════════════════════════════════════════════
     ADMIN USER MANAGEMENT (Supabase Auth-backed)
     Overrides the legacy local-only flows so user
     invites, password resets, and removals go
     through Supabase Auth + profiles table.
  ══════════════════════════════════════════════ */

  /* ── createInvitedUser — admin sends a Supabase invite email (magic link) ──
     The invitee receives an email with a link. Clicking it brings them to the
     CRM where they are auto-signed-in and prompted to create their own password.
     No admin-set password is ever transmitted or stored. ── */
  window.createInvitedUser=async function(){
    var nameEl=document.getElementById('inv-name');
    var emailEl=document.getElementById('inv-email');
    var roleEl=document.getElementById('inv-role');
    var err=document.getElementById('inv-err');
    var ok=document.getElementById('inv-ok');
    if(!nameEl||!emailEl||!roleEl){alert('Invite form not found — reload and try again.');return;}
    if(err)err.style.display='none';
    if(ok)ok.style.display='none';
    var name=nameEl.value.trim();
    var email=emailEl.value.trim().toLowerCase();
    var role=roleEl.value;
    function setErr(m){
      if(err){err.textContent=m;err.style.display='block';}
      else{alert(m);}
    }
    if(!name){setErr('Name is required');return;}
    if(!email||email.indexOf('@')<0){setErr('Valid email is required');return;}
    // GL-125: this used to dead-end here. The common reason to re-invite is
    // that the first invite link expired before they opened it, and the fix
    // for that is "Email reset" on their row — which sends a fresh link and
    // confirms the address on the way through. Say so instead of just "no".
    if((window.users||[]).find(function(u){return u.email.toLowerCase()===email;})){
      setErr(email + ' is already on the team list. If they never finished setting a password, use "Email reset" on their row to send them a fresh link.');
      return;
    }

    // ── Give immediate feedback BEFORE any async work ──
    var btn=document.querySelector('#invite-user-modal button.cbtn.pri');
    var origText=btn?btn.textContent:'Send Invite';
    if(btn){btn.disabled=true;btn.textContent='Sending…';}

    var sb=getSupa();
    if(!sb){setErr('Auth service unavailable.');if(btn){btn.disabled=false;btn.textContent=origText;}return;}

    try{
      var sess=await sb.auth.getSession();
      var token=sess&&sess.data&&sess.data.session&&sess.data.session.access_token;
      if(!token){
        setErr('Not signed in — please log in and try again.');
        if(btn){btn.disabled=false;btn.textContent=origText;}
        return;
      }
      var r=await fetch(_GL_SUPA_URL+'/functions/v1/invite-staff-user',{
        method:'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
        body:JSON.stringify({email:email,name:name,role:role,redirectTo:window.location.origin})
      });
      var d=await r.json();
      if(!r.ok||!d.ok){
        setErr(d.error||'Invite failed (HTTP '+r.status+') — see console');
        if(btn){btn.disabled=false;btn.textContent=origText;}
        return;
      }
      var initials=name.split(' ').map(function(p){return p[0];}).join('').toUpperCase().substring(0,2);
      window.users=window.users||[];
      window.users.push({id:d.userId||('u'+Date.now()),name:name,email:email,role:role,initials:initials,color:'#1a6fff',tc:'#fff',status:'invited',lastLogin:'Never'});
      if(ok){ok.style.display='block';ok.textContent='✓ Invite sent! '+name+' will receive an email with a link to set their password.';}
      if(typeof renderUsersPanel==='function')renderUsersPanel();
      if(typeof renderUsers==='function')renderUsers();
      if(typeof addNotification==='function')addNotification('👤 Invite sent: '+name,email+' — password-setup link emailed','success');
      setTimeout(function(){if(typeof closeInviteModal==='function')closeInviteModal();},4000);
    }catch(e){
      console.error('[GL] invite-staff-user threw',e);
      setErr('Failed: '+(e.message||'unknown error'));
      if(btn){btn.disabled=false;btn.textContent=origText;}
    }
  };

  /* ── resetPw — admin clicks Reset on a user row → send password reset email ── */
  window.resetPw=async function(uid){
    var u=(window.users||[]).find(function(x){return x.id===uid;});
    if(!u){alert('User not found.');return;}
    var sb=getSupa();
    if(!sb){alert('Auth service unavailable.');return;}
    if(!confirm('Send password reset email to '+u.email+'? They will click the link to choose a new password.'))return;
    try{
      var r=await sb.auth.resetPasswordForEmail(u.email,{redirectTo:window.location.origin});
      if(r.error){alert('Reset failed: '+r.error.message);return;}
      alert('✓ Password reset email sent to '+u.email);
      if(typeof addNotification==='function')addNotification('📧 Reset email sent',u.email,'success');
    }catch(e){
      console.error('[GL] resetPasswordForEmail threw',e);
      alert('Failed: '+(e.message||'unknown error'));
    }
  };

  /* ── Wrap openChangePwModal: toggle Current-password row when an admin
       picks another user (admin path uses reset email, not reauth). ── */
  (function(){
    var inner = window.openChangePwModal;
    window.openChangePwModal = function(){
      if(typeof inner === 'function') inner.apply(this, arguments);
      var oldRow = document.getElementById('change-pw-old');
      var sel    = document.getElementById('change-pw-user-sel');
      function updateOldVisibility(){
        if(!oldRow) return;
        var row = oldRow.closest('.frow') || oldRow.parentElement;
        if(!row) return;
        var selfPick = !sel || !sel.value || (window.currentUser && sel.value === window.currentUser.id);
        row.style.display = selfPick ? '' : 'none';
        if(!selfPick) oldRow.value = '';
      }
      if(sel && !sel._glOldHookBound){
        sel.addEventListener('change', updateOldVisibility);
        sel._glOldHookBound = true;
      }
      updateOldVisibility();
    };
  }());

  /* ── doChangePassword — change-password modal (self change OR admin reset other) ── */
  window.doChangePassword=async function(){
    var oldPw=(document.getElementById('change-pw-old')||{}).value||'';
    var newPw=(document.getElementById('change-pw-new')||{}).value||'';
    var confirmPw=(document.getElementById('change-pw-confirm')||{}).value||'';
    var err=document.getElementById('change-pw-err');
    var ok=document.getElementById('change-pw-ok');
    if(err)err.style.display='none';
    if(ok)ok.style.display='none';
    function setErr(m){if(err){err.textContent=m;err.style.display='block';}}
    function setOk(m){if(ok){ok.textContent=m;ok.style.display='block';}}
    var _pwErr = (window.glValidatePassword ? window.glValidatePassword(newPw) : (newPw.length < 8 ? 'Password must be at least 8 characters.' : null));
    if(_pwErr){ setErr(_pwErr); return; }
    if(newPw!==confirmPw){setErr('Passwords do not match.');return;}

    var sb=getSupa();
    if(!sb){setErr('Auth service unavailable.');return;}

    var isAdmin=window.currentUser&&window.currentUser.role==='admin';
    var sel=document.getElementById('change-pw-user-sel');
    var targetId=null;
    if(isAdmin&&sel&&sel.value&&window.currentUser&&sel.value!==window.currentUser.id)targetId=sel.value;

    if(!targetId){
      // Self-change: verify the current password by reauthenticating first.
      if(!oldPw){setErr('Enter your current password to confirm the change.');return;}
      if(oldPw===newPw){setErr('New password must differ from the current one.');return;}
      try{
        var check=await sb.auth.signInWithPassword({email:window.currentUser.email,password:oldPw});
        if(check.error){setErr('Current password is incorrect.');return;}
      }catch(e){setErr('Could not verify current password: '+(e.message||'unknown'));return;}
      try{
        var r=await sb.auth.updateUser({password:newPw});
        if(r.error){setErr(r.error.message);return;}
        setOk('Password updated.');
        if(typeof window.glAudit==='function')window.glAudit('password_changed_self',window.currentUser.email,{});
        if(typeof addNotification==='function')addNotification('🔑 Password changed','Your password was updated','success');
        setTimeout(function(){if(typeof closeChangePwModal==='function')closeChangePwModal();},1500);
      }catch(e){setErr('Failed: '+(e.message||'unknown'));}
    }else{
      var target=(window.users||[]).find(function(u){return u.id===targetId;});
      if(!target){setErr('Target user not found.');return;}
      try{
        var rr=await sb.auth.resetPasswordForEmail(target.email,{redirectTo:window.location.origin});
        if(rr.error){setErr(rr.error.message);return;}
        setOk('Reset email sent to '+target.email+'.');
        if(typeof addNotification==='function')addNotification('📧 Reset email sent',target.email,'success');
        setTimeout(function(){if(typeof closeChangePwModal==='function')closeChangePwModal();},2000);
      }catch(e){setErr('Failed: '+(e.message||'unknown'));}
    }
  };

  /* ── removeUser — soft delete (status=inactive); hard delete needs dashboard ── */
  window.removeUser=async function(id){
    var u=(window.users||[]).find(function(x){return x.id===id;});
    if(!u)return;
    if(!confirm('Remove '+u.name+'? They will lose CRM access immediately.\n\nNote: their Supabase Auth account remains. To fully delete, remove from the Auth → Users dashboard.'))return;
    var sb=getSupa();
    var uuidRe=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if(sb&&uuidRe.test(u.id||'')){
      try{
        // updated_at is bumped automatically by the trg_profiles_updated_at
        // trigger (see 20260522000000_profiles_updated_at.sql) — don't send it
        // here or the UPDATE 400's against deployments that haven't run
        // the migration yet.
        // .select() makes PostgREST return the updated rows, so a silent RLS
        // rejection (no error, 0 rows) can't be mistaken for success.
        var r=await sb.from('profiles').update({status:'inactive'}).eq('id',u.id).select();
        if(r.error){
          console.warn('[GL] profile status update failed',r.error);
          if(typeof addNotification==='function') addNotification('Remove failed', r.error.message, 'error');
          return;
        }
        if(Array.isArray(r.data)&&r.data.length===0){
          console.warn('[GL] profile status update affected 0 rows');
          if(typeof addNotification==='function') addNotification('Remove failed','The server rejected the change — the user has NOT been removed.','error');
          return;
        }
      }catch(e){
        console.error('[GL] removeUser profile update threw',e);
        if(typeof addNotification==='function') addNotification('Remove failed','Could not reach the server — the user has NOT been removed.','error');
        return;
      }
    }
    if(window.users)window.users=window.users.filter(function(x){return x.id!==id;});
    if(typeof renderUsersPanel==='function')renderUsersPanel();
    if(typeof renderUsers==='function')renderUsers();
    if(typeof addNotification==='function')addNotification('👤 User removed: '+u.name,u.email,'warning');
  };

  /* ── sendResetLink — public "Forgot password?" → email a reset link ── */
  window.sendResetLink=async function(){
    var email=(document.getElementById('reset-email-inp')||{}).value||'';
    email=email.trim().toLowerCase();
    // GL-118: this showed "reset link sent" BEFORE asking the server and never
    // read its answer, so a rejected address ("mkrail@gmail", no .com) looked
    // like success and no email ever came. Only a real server OK shows it now.
    // Unknown-but-valid addresses still get the neutral message (Supabase does
    // not error for them), so this does not reveal who has an account.
    var step1=document.getElementById('reset-step1');
    var errEl=document.getElementById('reset-err');
    if(!errEl&&step1){
      errEl=document.createElement('div');
      errEl.id='reset-err';
      errEl.setAttribute('style','display:none;color:#ff8579;font-size:12px;margin:-4px 0 11px');
      step1.insertBefore(errEl,step1.querySelector('button'));
    }
    function showErr(m){if(errEl){errEl.textContent=m;errEl.style.display='block';}else alert(m);}
    if(errEl)errEl.style.display='none';
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)){showErr('That email address is incomplete — check it ends in something like .com.');return;}
    var sb=getSupa();
    if(!sb){showErr('Auth service unavailable. Try again in a moment.');return;}
    var btn=step1&&step1.querySelector('button');
    if(btn){btn.disabled=true;}
    try{
      var r=await sb.auth.resetPasswordForEmail(email,{redirectTo:window.location.origin});
      if(r&&r.error){
        console.error('[GL] resetPasswordForEmail rejected',r.error);
        var m=r.error.message||'';
        showErr(/rate|seconds|too many/i.test(m)
          ? 'Too many reset requests. Wait a minute, then try again.'
          : 'The reset email could not be sent: '+m);
        return;
      }
      step1.style.display='none';
      document.getElementById('reset-success').style.display='block';
    }catch(e){
      console.error('[GL] resetPasswordForEmail threw',e);
      showErr('The reset email could not be sent. Check your connection and try again.');
    }finally{
      if(btn)btn.disabled=false;
    }
  };

  /* ── checkPw addition: reject inactive profiles (applied via wrapping) ── */
  var _glOrigCheckPw=window.checkPw;
  window.checkPw=async function(){
    var origLoginUser=window.loginUser;
    var rejectedReason=null;
    // Intercept loginUser briefly to inspect the profile before completing
    window.loginUser=function(u){
      if(u&&u.status==='inactive'){
        rejectedReason='inactive';
        return;
      }
      origLoginUser(u);
    };
    try{
      await _glOrigCheckPw();
    }finally{
      window.loginUser=origLoginUser;
    }
    if(rejectedReason==='inactive'){
      var err=document.getElementById('pw-err');
      if(err){err.style.display='block';err.textContent='This account has been disabled.';}
      // Also sign out the orphan session so we don't leak auth
      var sb=getSupa();if(sb){try{await sb.auth.signOut();}catch(e){}}
    }
  };

  /* ── FIX DOM STRUCTURE ── */
  function fixDOMStructure(){
    if(fixDOMStructure._done)return;
    var panel=document.getElementById('crm-panel'),top=document.getElementById('crm-top'),body=document.getElementById('crm-body'),notif=document.getElementById('notif-panel'),ov=document.getElementById('cnav-overlay');
    if(!panel||!top||!body)return;
    if(notif&&notif.parentElement===top)panel.appendChild(notif);
    if(ov&&ov.parentElement===top)panel.appendChild(ov);
    if(body.parentElement===top)panel.appendChild(body);
    fixDOMStructure._done=true;
  }
  fixDOMStructure();
  if(!fixDOMStructure._done) document.addEventListener('DOMContentLoaded',fixDOMStructure);
  if(!fixDOMStructure._done) setTimeout(fixDOMStructure,100);

  /* ── LOGIN USER ── */
  window.loginUser=function(u){
    window.currentUser=u;u.lastLogin='Just now';fixDOMStructure();
    if(typeof closePw==='function')closePw();
    var $=function(id){return document.getElementById(id);};
    if($('crm-av-init'))$('crm-av-init').textContent=u.initials||u.name[0].toUpperCase();
    if($('crm-user-name'))$('crm-user-name').textContent=u.name;
    var rb=$('crm-role-badge');
    if(rb){rb.textContent=u.role.charAt(0).toUpperCase()+u.role.slice(1);rb.style.cssText=u.role==='admin'?'background:rgba(245,200,66,.12);color:#d4a200;border:1px solid rgba(245,200,66,.25)':u.role==='sales'?'background:rgba(26,111,255,.12);color:#6b9fff;border:1px solid rgba(26,111,255,.25)':u.role==='warehouse'?'background:rgba(168,85,247,.12);color:#c4a4f8;border:1px solid rgba(168,85,247,.25)':'background:rgba(255,255,255,.06);color:#6b87ad';}
    if((u.role==='admin'||u.role==='sales')&&(typeof window.glCan!=='function'||window.glCan('page.warehouse'))){var nw=$('nav-warehouse');if(nw)nw.style.display='flex';}
    if((u.role==='admin'||u.role==='sales')&&(typeof window.glCan!=='function'||window.glCan('page.ingredients'))){var ni=$('nav-ingredients');if(ni)ni.style.display='flex';}
    if(u.role==='admin'){var nu=$('nav-users'),nc=$('nav-customers');if(nu)nu.style.display='flex';if(nc)nc.style.display='flex';var tbu=$('top-btn-users'),tbb=$('top-btn-backup'),tbd=$('top-btn-digest');if(tbu)tbu.style.display='';if(tbb)tbb.style.display='';if(tbd)tbd.style.display='';}
    var panel=$('crm-panel');if(panel)panel.classList.add('show');document.body.style.overflow='hidden';
    if(!window.crmInited&&typeof initCRM==='function')initCRM();
    // Staff-only install nudge. pwa-install.js stashes the beforeinstallprompt
    // event and never mounts the banner on the marketing site or the customer
    // portal; this is where it becomes available. No-op if none was offered.
    if(typeof window.maybeShowInstallBanner==='function')window.maybeShowInstallBanner();
    if(typeof addAIToolbar==='function')addAIToolbar();
    if(typeof addNotifBadge==='function')addNotifBadge();
    if(typeof checkStaleDeals==='function')checkStaleDeals();
    if(typeof loadNotifications==='function')loadNotifications();
    setTimeout(function(){var n=document.querySelector('.cnav');if(n)n.scrollTop=0;},150);
    if(window.GL_HOOKS && window.GL_HOOKS._loginHooks){
      window.GL_HOOKS._loginHooks.forEach(function(fn){ try{ fn(u); }catch(e){ console.warn('[GL] login hook threw',e); } });
    }
  };

  /* Expose Supabase factory so external modules can call window.glGetSupa() if needed */
  window.glGetSupa = getSupa;

  /* ── Session expiry: say so, instead of looking broken (GL-088) ─────────────
     On 2026-09-15 the owner reported "95% of the admin area is broken": empty
     dashboard, empty pipeline, dead nav. Nothing was broken. The refresh token
     had failed (400 on /auth/v1/token), every query came back 401, and the CRM
     shell kept rendering as if signed in — with no data and no explanation. The
     error logger was itself 401-blocked, so not even error_log recorded it.

     This watches for exactly that state and names it: a staff shell is open
     (window.currentUser is set) but there is no longer a valid session.

     Telling an expiry from a deliberate sign-out: every intentional path
     (glSignOut, logoutCRM, MFA cancel) clears window.currentUser right after it
     calls signOut. An expiry does not. So on SIGNED_OUT this waits a moment and
     only speaks if currentUser is still set. A periodic check covers the case
     where refresh fails without emitting an event.

     It shows a banner with a button rather than reloading on its own, because
     an auto-reload would throw away whatever form the person was half-way
     through; this way they can copy it out first. */
  (function watchSessionExpiry(){
    var sb = getSupa();
    if(!sb || !sb.auth || typeof sb.auth.getSession !== 'function'){ setTimeout(watchSessionExpiry, 500); return; }
    var shown = false;

    function showExpired(){
      if(shown || !window.currentUser) return;
      shown = true;
      var bar = document.createElement('div');
      bar.id = 'gl-session-expired';
      bar.setAttribute('role', 'alert');
      bar.setAttribute('style', 'position:fixed;top:0;left:0;right:0;z-index:100000;display:flex;align-items:center;justify-content:center;gap:14px;flex-wrap:wrap;padding:12px 16px;background:#7a1f16;color:#fff;font:600 14px/1.4 system-ui,sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.4)');
      var msg = document.createElement('span');
      msg.textContent = 'Your session has expired, so nothing will load or save. Copy anything you were typing, then sign in again.';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Sign in again';
      btn.setAttribute('style', 'padding:7px 16px;border:0;border-radius:6px;background:#fff;color:#7a1f16;font-weight:800;cursor:pointer');
      btn.addEventListener('click', function(){ window.location.reload(); });
      bar.appendChild(msg); bar.appendChild(btn);
      document.body.appendChild(bar);
      console.warn('[GL] session expired while the CRM was open');
    }

    async function check(){
      if(shown || !window.currentUser) return;
      try {
        var r = await sb.auth.getSession();
        var s = r && r.data && r.data.session;
        // No session, or one that expired over a minute ago and was never
        // refreshed (auto-refresh gave up).
        if(!s || (s.expires_at && s.expires_at * 1000 < Date.now() - 60000)) showExpired();
      } catch(e){ /* a failed check is not evidence of expiry */ }
    }
    window.glCheckSessionExpiry = check;   // for tests and manual verification

    if(typeof sb.auth.onAuthStateChange === 'function'){
      sb.auth.onAuthStateChange(function(event){
        if(event === 'SIGNED_OUT') setTimeout(function(){ if(window.currentUser) check(); }, 1500);
        if(event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED'){
          var old = document.getElementById('gl-session-expired');
          if(old){ old.remove(); shown = false; }
        }
      });
    }
    setInterval(check, 60000);
    document.addEventListener('visibilitychange', function(){ if(!document.hidden) check(); });
  })();

}());
