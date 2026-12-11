-- Ingredient tracking — live proof (migration 20261211120000, Codex review
-- 2026-12-11). Rolled back.
--
-- tests/ingredients.test.cjs drives the real page against a stand-in
-- database and checks what the page SENDS. This checks what the database
-- ACCEPTS from each kind of caller, whatever the page does:
--
--   staff             : review fix A (same ingredient), fix B (release needs
--                       passed checks and a COA, required by default and
--                       overridable only with a reason), and the original
--                       rules (no direct stock edits, no double counting,
--                       client stock stays with its client, units, append-only)
--   warehouse role    : sees containers, not job lines or reservations, and
--                       is still held to the reservations it cannot see
--   portal customer   : nothing
--   self-registered   : nothing (signup is open: this is a real attacker)
--   anon              : nothing
--
--   supabase db query --linked -f scripts/ingredient-tracking-proof.sql
--
-- Every row it creates is rolled back. Container codes are drawn from a
-- sequence, and sequences do not roll back, so a run leaves a gap of a few
-- numbers in the GL-###### series. Nothing is printed with those numbers.

begin;

create temporary table proof(seq serial, assertion text, observed text, verdict text);
grant insert, select on proof to authenticated, anon;
grant usage on sequence proof_seq_seq to authenticated, anon;

-- Runs one statement AS THE CURRENT ROLE and records whether the outcome is
-- the one wanted. p_want = 'accepted', or a piece of text the refusal must
-- contain: a refusal for the wrong reason is a FAIL, not a pass.
create function pg_temp.expect(p_name text, p_sql text, p_want text) returns void
language plpgsql as $f$
declare v_obs text; v_ok boolean;
begin
  begin
    execute p_sql;
    v_obs := 'accepted';
  exception when others then
    v_obs := 'refused: ' || sqlerrm;
  end;
  v_ok := case when p_want = 'accepted' then v_obs = 'accepted'
               else v_obs like 'refused:%' and position(lower(p_want) in lower(v_obs)) > 0 end;
  insert into proof(assertion, observed, verdict)
  values (p_name, left(v_obs, 300), case when v_ok then 'PASS' else 'FAIL' end);
end $f$;

create function pg_temp.fact(p_name text, p_ok boolean, p_obs text) returns void
language plpgsql as $f$
begin
  insert into proof(assertion, observed, verdict)
  values (p_name, left(coalesce(p_obs, '(null)'), 300), case when p_ok then 'PASS' else 'FAIL' end);
end $f$;
grant execute on function pg_temp.expect(text, text, text) to authenticated, anon;
grant execute on function pg_temp.fact(text, boolean, text) to authenticated, anon;

do $proof$
declare
  v_staff uuid; v_wh uuid; v_cust uuid; v_client uuid; v_other uuid; v_stranger uuid := gen_random_uuid();
  v_p1 uuid; v_p2 uuid; v_loc uuid;
  r_mango uuid; r_citric uuid; r_citric_b uuid; r_other uuid; r_litre uuid;
  k_citric uuid; k_mango uuid; k_sugar uuid; a_citric uuid;
  v_n int; v_t text; v_num numeric;
begin
  -- ── fixtures (as the owner) ─────────────────────────────────────────────
  select p.id into v_staff from public.profiles p
   where coalesce(p.status,'active') <> 'inactive' and p.role = 'admin' limit 1;
  select p.id into v_wh from public.profiles p
   where coalesce(p.status,'active') <> 'inactive' and p.role = 'warehouse' limit 1;
  select cu.auth_user_id, cu.client_id into v_cust, v_client
    from public.customer_users cu join public.clients c on c.id = cu.client_id
   where cu.active and cu.auth_user_id is not null
     and not exists (select 1 from public.profiles pr where pr.id = cu.auth_user_id)
   order by (c.name ilike 'ZZ Portal QA%') desc limit 1;
  select id into v_other from public.clients where id <> v_client limit 1;
  if v_staff is null or v_wh is null or v_cust is null or v_other is null then
    insert into proof(assertion, observed, verdict) values ('fixtures present',
      format('staff=%s warehouse=%s customer=%s other client=%s', v_staff, v_wh, v_cust, v_other), 'INCOMPLETE');
    return;
  end if;

  insert into public.projects (client_id, name) values (v_client, 'zz ing proof job') returning id into v_p1;
  insert into public.projects (client_id, name) values (v_other,  'zz ing proof other') returning id into v_p2;
  insert into public.ing_locations (name, kind) values ('zz ing proof shelf', 'shelf') returning id into v_loc;

  -- Storage: read and upload only, never update or delete (fix B evidence).
  select count(*) into v_n from pg_policies
   where schemaname = 'storage' and tablename = 'objects' and policyname like 'ingredient-docs%'
     and cmd in ('UPDATE','DELETE','ALL');
  perform pg_temp.fact('B: no storage policy lets anyone update or delete an ingredient document', v_n = 0, v_n || ' such policies');

  -- ── staff ───────────────────────────────────────────────────────────────
  perform set_config('request.jwt.claims', json_build_object('sub', v_staff, 'role', 'authenticated')::text, true);
  set local role authenticated;

  insert into public.ing_requirements (project_id, client_id, ingredient, required_qty, unit)
    values (v_p1, v_client, 'Mango flavor', 10, 'kg') returning id into r_mango;
  insert into public.ing_requirements (project_id, client_id, ingredient, required_qty, unit)
    values (v_p1, v_client, 'Citric acid', 10, 'kg') returning id into r_citric;
  insert into public.ing_requirements (project_id, client_id, ingredient, required_qty, unit)
    values (v_p2, v_other, 'Mango flavor', 10, 'kg') returning id into r_other;
  insert into public.ing_requirements (project_id, client_id, ingredient, required_qty, unit)
    values (v_p2, v_other, 'Citric acid', 30, 'kg') returning id into r_citric_b;
  insert into public.ing_requirements (project_id, client_id, ingredient, required_qty, unit)
    values (v_p1, v_client, 'Citric acid', 10, 'L') returning id into r_litre;

  -- Shared citric acid, checks all passed at receiving, COA overridden.
  perform pg_temp.expect('B: a COA override without a reason is refused',
    format('insert into public.ing_containers (ingredient, unit, qty_received, coa_required) values (''Citric acid'', ''kg'', 1, false)'),
    'coa_override_reason');
  insert into public.ing_containers (ingredient, unit, qty_received, location_id, identity_ok, packing_slip_ok, condition_ok,
                                     coa_required, coa_override_reason)
    values ('  citric   ACID ', 'kg', 20, v_loc, true, true, true, false, 'proof: food-grade commodity, supplier spec on file')
    returning id into k_citric;
  select note into v_t from public.ing_events where container_id = k_citric and kind = 'receive';
  perform pg_temp.fact('B: a COA override and its reason are in the history',
    v_t like '%COA override: proof: food-grade commodity, supplier spec on file', v_t);
  -- The client's mango flavor, nothing checked yet.
  insert into public.ing_containers (ingredient, unit, qty_received, client_id, project_id, location_id)
    values ('Mango flavor', 'kg', 5, v_client, v_p1, v_loc) returning id into k_mango;

  -- Fix A: the right ingredient
  perform pg_temp.expect('A: manual reservation of citric acid against a mango flavor line is refused',
    format('insert into public.ing_allocations (container_id, requirement_id, qty_allocated) values (%L, %L, 5)', k_citric, r_mango),
    'Only the same ingredient');
  -- The receiving path: the page inserts the container, then the reservation.
  insert into public.ing_containers (ingredient, unit, qty_received, client_id, project_id, location_id)
    values ('Cane sugar', 'kg', 4, v_client, v_p1, v_loc) returning id into k_sugar;
  perform pg_temp.expect('A: receiving cane sugar and reserving it for the mango flavor line is refused',
    format('insert into public.ing_allocations (container_id, requirement_id, qty_allocated) values (%L, %L, 4)', k_sugar, r_mango),
    'Only the same ingredient');
  perform pg_temp.expect('A: "  citric   ACID " is the same ingredient as "Citric acid" (case and spacing ignored)',
    format('insert into public.ing_allocations (container_id, requirement_id, qty_allocated) values (%L, %L, 5)', k_citric, r_citric),
    'accepted');
  select id into a_citric from public.ing_allocations where container_id = k_citric and requirement_id = r_citric;
  perform pg_temp.expect('A: a reserved container cannot be renamed to another ingredient',
    format('update public.ing_containers set ingredient = %L where id = %L', 'Mango flavor', k_citric),
    'cannot change');
  perform pg_temp.expect('A: a reserved container can still be re-spelled (same ingredient)',
    format('update public.ing_containers set ingredient = %L where id = %L', 'Citric Acid', k_citric),
    'accepted');
  perform pg_temp.expect('A: a job line with stock reserved cannot be renamed to another ingredient',
    format('update public.ing_requirements set ingredient = %L where id = %L', 'Mango flavor', r_citric),
    'are fixed');
  perform pg_temp.expect('A: a job line with stock reserved cannot be moved to another client''s job',
    format('update public.ing_requirements set project_id = %L, client_id = %L where id = %L', v_p2, v_other, r_citric),
    'are fixed');
  perform pg_temp.expect('A: an unreserved job line can still be renamed',
    format('update public.ing_requirements set ingredient = %L where id = %L', 'Mango flavour', r_mango),
    'accepted');

  -- Fix B: release needs passed checks and, where required, a COA
  select note into v_t from public.ing_events where container_id = k_mango and kind = 'receive';
  perform pg_temp.fact('B: the receive event records each check as received, and a COA is required by default',
    v_t = 'Identity not checked · Packing slip not checked · Condition not checked · COA required', v_t);
  perform pg_temp.expect('B: release with no checks recorded is refused',
    format('insert into public.ing_events (container_id, kind) values (%L, ''release'')', k_mango),
    'identity not checked; packing slip not checked; condition not checked');
  update public.ing_containers set identity_ok = true, packing_slip_ok = true, condition_ok = false where id = k_mango;
  perform pg_temp.expect('B: release with a FAILED check is refused',
    format('insert into public.ing_events (container_id, kind) values (%L, ''release'')', k_mango),
    'condition FAILED');
  update public.ing_containers set condition_ok = true where id = k_mango;
  perform pg_temp.expect('B: release with a required COA missing is refused',
    format('insert into public.ing_events (container_id, kind) values (%L, ''release'')', k_mango),
    'COA required but not attached');
  insert into public.ing_documents (container_id, kind, path, filename)
    values (k_mango, 'label_photo', 'containers/' || k_mango || '/label.jpg', 'label.jpg');
  perform pg_temp.expect('B: another document is not a COA',
    format('insert into public.ing_events (container_id, kind) values (%L, ''release'')', k_mango),
    'COA required but not attached');
  insert into public.ing_documents (container_id, kind, path, filename)
    values (k_mango, 'coa', 'containers/' || k_mango || '/coa.pdf', 'coa.pdf');
  perform pg_temp.expect('B: all checks passed and the COA attached: release is accepted',
    format('insert into public.ing_events (container_id, kind) values (%L, ''release'')', k_mango),
    'accepted');
  select status into v_t from public.ing_containers where id = k_mango;
  perform pg_temp.fact('B: and the container is available', v_t = 'available', v_t);
  select count(*) into v_n from public.ing_events where container_id = k_mango and kind = 'inspect' and created_by = v_staff;
  perform pg_temp.fact('B: each change to the checks is in the history, with who made it', v_n = 2, v_n || ' inspect events');
  perform pg_temp.expect('B: checks cannot be changed after release',
    format('update public.ing_containers set condition_ok = false where id = %L', k_mango),
    'only be changed while it is on hold');
  perform pg_temp.expect('B: an inspect event cannot be written by hand',
    format('insert into public.ing_events (container_id, kind, note) values (%L, ''inspect'', ''all fine'')', k_mango),
    'written by the system');
  perform pg_temp.expect('B: the COA cannot be deleted',
    format('delete from public.ing_documents where container_id = %L and kind = ''coa''', k_mango),
    'permission denied');
  perform pg_temp.expect('B: the release time cannot be written directly',
    format('update public.ing_containers set released_at = now() where id = %L', k_sugar),
    'permission denied');

  -- The original rules, still holding
  perform pg_temp.expect('stock status cannot be written directly (only through an event)',
    format('update public.ing_containers set status = ''available'' where id = %L', k_sugar),
    'permission denied');
  perform pg_temp.expect('remaining quantity cannot be written directly',
    format('update public.ing_containers set qty_remaining = 99 where id = %L', k_citric),
    'permission denied');
  perform pg_temp.expect('the same kilo cannot be reserved for two jobs (shared 20 kg, 5 reserved, 16 more asked by another job)',
    format('insert into public.ing_allocations (container_id, requirement_id, qty_allocated) values (%L, %L, 16)', k_citric, r_citric_b),
    'Only 15.000 kg');
  perform pg_temp.expect('client stock cannot be reserved for another client''s job',
    format('insert into public.ing_allocations (container_id, requirement_id, qty_allocated) values (%L, %L, 1)', k_mango, r_other),
    'belongs to another client');
  perform pg_temp.expect('a kilogram container cannot be reserved against a litre line',
    format('insert into public.ing_allocations (container_id, requirement_id, qty_allocated) values (%L, %L, 1)', k_citric, r_litre),
    'cannot be compared');
  perform pg_temp.expect('a reservation cannot grow past what is unreserved',
    format('update public.ing_allocations set qty_allocated = 21 where id = %L', a_citric),
    'unreserved');
  perform pg_temp.expect('stock on hold cannot be used',
    format('insert into public.ing_events (container_id, kind, qty) values (%L, ''use'', 1)', k_sugar),
    'on hold');
  perform pg_temp.expect('a receive event cannot be written by hand',
    format('insert into public.ing_events (container_id, kind, qty) values (%L, ''receive'', 1)', k_sugar),
    'written by the system');
  perform pg_temp.expect('the history cannot be edited',
    format('update public.ing_events set note = ''edited'' where container_id = %L', k_mango),
    'permission denied');
  perform pg_temp.expect('the history cannot be deleted',
    format('delete from public.ing_events where container_id = %L', k_mango),
    'permission denied');
  -- Released citric acid for the warehouse part below.
  insert into public.ing_events (container_id, kind) values (k_citric, 'release');

  -- ── warehouse role ──────────────────────────────────────────────────────
  perform set_config('request.jwt.claims', json_build_object('sub', v_wh, 'role', 'authenticated')::text, true);
  select count(*) into v_n from public.ing_containers where id in (k_citric, k_mango, k_sugar);
  perform pg_temp.fact('warehouse: sees the containers it receives and moves', v_n = 3, v_n || ' of 3');
  select count(*) into v_n from public.ing_requirements where id in (r_mango, r_citric, r_other, r_litre);
  perform pg_temp.fact('warehouse: sees no job lines', v_n = 0, v_n || ' rows');
  select count(*) into v_n from public.ing_allocations where container_id = k_citric;
  perform pg_temp.fact('warehouse: sees no reservation rows (Codex warehouse decision)', v_n = 0, v_n || ' rows');
  perform pg_temp.expect('warehouse: still cannot take reserved stock as free stock (20 kg, 5 reserved, 16 asked)',
    format('insert into public.ing_events (container_id, kind, qty) values (%L, ''use'', 16)', k_citric),
    'Only 15.000 kg here is unreserved');
  select count(*) into v_n from public.ing_events where container_id = k_citric and kind = 'use';
  perform pg_temp.fact('warehouse: (nothing was taken by the refused use)', v_n = 0, v_n || ' use events');
  perform pg_temp.expect('warehouse: still cannot count a container below its reservations',
    format('insert into public.ing_events (container_id, kind, qty, note) values (%L, ''adjust'', 3, ''count'')', k_citric),
    'reserved for jobs');
  perform pg_temp.expect('warehouse: can use unreserved stock',
    format('insert into public.ing_events (container_id, kind, qty) values (%L, ''use'', 1)', k_citric),
    'accepted');
  perform pg_temp.expect('warehouse: cannot reserve stock (job lines are not visible to it)',
    format('insert into public.ing_allocations (container_id, requirement_id, qty_allocated) values (%L, %L, 1)', k_citric, r_citric),
    'not found');

  -- ── portal customer (owns the client the mango flavor belongs to) ──────
  perform set_config('request.jwt.claims', json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
  select (select count(*) from public.ing_containers) + (select count(*) from public.ing_requirements)
       + (select count(*) from public.ing_allocations) + (select count(*) from public.ing_events)
       + (select count(*) from public.ing_documents) + (select count(*) from public.ing_locations) into v_n;
  perform pg_temp.fact('portal customer: reads nothing, not even its own client''s stock', v_n = 0, v_n || ' rows');
  perform pg_temp.expect('portal customer: cannot read a reserved total',
    format('select public.ing_open_reserved(%L)', k_citric), 'Not permitted');
  perform pg_temp.expect('portal customer: cannot receive stock',
    format('insert into public.ing_containers (ingredient, unit, qty_received) values (''x'', ''kg'', 1)'), 'row-level security');
  select count(*) into v_n from storage.objects where bucket_id = 'ingredient-docs';
  perform pg_temp.fact('portal customer: sees no ingredient documents in storage', v_n = 0, v_n || ' objects');

  -- ── self-registered stranger ────────────────────────────────────────────
  perform set_config('request.jwt.claims', json_build_object('sub', v_stranger, 'role', 'authenticated')::text, true);
  select (select count(*) from public.ing_containers) + (select count(*) from public.ing_requirements)
       + (select count(*) from public.ing_allocations) + (select count(*) from public.ing_events)
       + (select count(*) from public.ing_documents) + (select count(*) from public.ing_locations) into v_n;
  perform pg_temp.fact('stranger: reads nothing', v_n = 0, v_n || ' rows');
  perform pg_temp.expect('stranger: cannot read a reserved total',
    format('select public.ing_container_reserved(%L)', k_citric), 'Not permitted');

  -- ── anon ────────────────────────────────────────────────────────────────
  perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
  set local role anon;
  perform pg_temp.expect('anon: cannot read containers', 'select count(*) from public.ing_containers', 'permission denied');
  perform pg_temp.expect('anon: cannot call the reserved-total function', format('select public.ing_open_reserved(%L)', k_citric), 'permission denied');
end
$proof$;

reset role;
select seq, verdict, assertion, observed from proof order by seq;
rollback;
