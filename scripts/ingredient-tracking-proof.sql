-- Ingredient tracking integrity: live proof.
--
-- Run against any environment with 20261211120000_ingredient_tracking.sql
-- applied. Creates its own fixtures, asserts as staff, warehouse and a
-- self-registered stranger, and ROLLS BACK, so it leaves nothing behind.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/ingredient-tracking-proof.sql
--
-- Needs a superuser-ish session (postgres) because it switches role per check
-- with SET LOCAL ROLE authenticated and a request.jwt.claims for each identity,
-- the same way PostgREST does. Every row of the final table must say PASS.
--
-- Review handoff 2026-12-11, items covered:
--   I*  a container can only be reserved for a job line of the SAME ingredient,
--       through manual reservation and through receiving, and neither side can
--       be renamed out from under a reservation afterwards
--   R*  release requires identity, packing slip and condition to have PASSED
--       (not checked and failed both refuse), plus every document the
--       container was marked as needing
--   W*  warehouse reads no reservations or job lines, and the reservation
--       guard still holds for a warehouse caller who cannot see them
--   X*  a self-registered stranger reads and writes nothing

\set ON_ERROR_STOP on
begin;

create schema proof_tmp;
create table proof_tmp.result(n serial, id text, assertion text, observed text, verdict text);
grant usage on schema proof_tmp to authenticated;
grant insert, select on proof_tmp.result to authenticated;
grant usage on sequence proof_tmp.result_n_seq to authenticated;

-- Raise unless cond; lets a SELECT be an assertion.
create function proof_tmp.must(cond boolean, what text) returns void language plpgsql as $f$
begin if not coalesce(cond, false) then raise exception 'ASSERT: %', what; end if; end $f$;
grant execute on function proof_tmp.must(boolean, text) to authenticated;

-- Run sql as `who` (a profiles id, or any uuid for a stranger). expect is
-- 'ok', or a regex the refusal message must match: a refusal for the WRONG
-- reason (a typo, a missing grant) is a FAIL, not a pass.
create function proof_tmp.t(p_id text, p_what text, p_who uuid, p_sql text, p_expect text)
returns void language plpgsql as $f$
declare v_obs text; v_ok boolean;
begin
  begin
    execute 'set local role authenticated';
    perform set_config('request.jwt.claims', json_build_object('sub', p_who, 'role', 'authenticated')::text, true);
    execute p_sql;
    v_obs := 'allowed';
    v_ok := (p_expect = 'ok');
    -- keep the effect of an allowed statement; undo nothing
    execute 'reset role';
  exception when others then
    v_obs := 'refused: ' || sqlerrm;
    v_ok := (p_expect <> 'ok' and sqlerrm ~* p_expect);
  end;
  execute 'reset role';
  perform set_config('request.jwt.claims', '', true);
  insert into proof_tmp.result(id, assertion, observed, verdict)
    values (p_id, p_what, v_obs, case when v_ok then 'PASS' else 'FAIL' end);
end $f$;

\o /dev/null
-- ── fixtures (as owner) ─────────────────────────────────────────────────────
insert into public.profiles (id, role, status) values
  ('a0000000-0000-4000-8000-0000000000a1', 'admin', 'active'),
  ('a0000000-0000-4000-8000-0000000000b1', 'warehouse', 'active')
on conflict (id) do nothing;
insert into public.clients (id, name) values
  ('c0000000-0000-4000-8000-0000000000a1', 'PROOF client A'),
  ('c0000000-0000-4000-8000-0000000000b1', 'PROOF client B');
insert into public.projects (id, client_id, name) values
  ('d0000000-0000-4000-8000-0000000000a1', 'c0000000-0000-4000-8000-0000000000a1', 'PROOF job A'),
  ('d0000000-0000-4000-8000-0000000000b1', 'c0000000-0000-4000-8000-0000000000b1', 'PROOF job B');
insert into public.ing_requirements (id, project_id, client_id, ingredient, required_qty, unit) values
  ('e0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-0000000000a1', 'c0000000-0000-4000-8000-0000000000a1', 'PROOF Allen Mango AF19035', 4, 'kg'),
  ('e0000000-0000-4000-8000-00000000000c', 'd0000000-0000-4000-8000-0000000000a1', 'c0000000-0000-4000-8000-0000000000a1', 'PROOF Citric acid', 10, 'lb'),
  ('e0000000-0000-4000-8000-00000000000d', 'd0000000-0000-4000-8000-0000000000a1', 'c0000000-0000-4000-8000-0000000000a1', 'PROOF Sucralose', 1, 'kg');

\set staff '''a0000000-0000-4000-8000-0000000000a1'''
\set wh    '''a0000000-0000-4000-8000-0000000000b1'''
\set anyone '''f0000000-0000-4000-8000-00000000dead'''

-- Containers are received by staff through the API path, never with an id:
-- each is found again by its supplier lot.
select proof_tmp.t('F1', 'staff receives the fixture containers', :staff, $s$
  insert into public.ing_containers (ingredient, client_id, unit, qty_received, supplier_lot,
                                     identity_ok, packing_slip_ok, condition_ok) values
    ('PROOF Citric acid',            null, 'kg', 5, 'P-CIT',  true, true, true),
    ('  proof   CITRIC acid ',       null, 'kg', 5, 'P-CIT2', true, true, true),
    ('PROOF Allen Mango AF19035', 'c0000000-0000-4000-8000-0000000000a1', 'kg', 2, 'P-MANGO', true, true, true),
    ('PROOF Sucralose',              null, 'kg', 3, 'P-SUC',  true, true, true)
$s$, 'ok');

-- ── I: ingredient identity ──────────────────────────────────────────────────
select proof_tmp.t('I1', 'manual reserve: citric acid against the MANGO job line', :staff, $s$
  insert into public.ing_allocations (container_id, requirement_id, qty_allocated)
  values ((select id from public.ing_containers where supplier_lot = 'P-CIT'), 'e0000000-0000-4000-8000-00000000000a', 1)
$s$, 'job line is for');

select proof_tmp.t('I2', 'manual reserve: citric acid against the citric acid line (must work)', :staff, $s$
  insert into public.ing_allocations (container_id, requirement_id, qty_allocated)
  values ((select id from public.ing_containers where supplier_lot = 'P-CIT'), 'e0000000-0000-4000-8000-00000000000c', 2)
$s$, 'ok');

select proof_tmp.t('I3', 'name rule: case and spacing differences still match (must work)', :staff, $s$
  insert into public.ing_allocations (container_id, requirement_id, qty_allocated)
  values ((select id from public.ing_containers where supplier_lot = 'P-CIT2'), 'e0000000-0000-4000-8000-00000000000c', 1)
$s$, 'ok');

-- Receiving inserts the containers, then reserves the chosen line: the same
-- two writes the page makes on + Receive delivery.
select proof_tmp.t('I4', 'receiving: new citric acid container reserved to the MANGO line', :staff, $s$
  with c as (
    insert into public.ing_containers (ingredient, client_id, unit, qty_received, supplier_lot)
    values ('PROOF Citric acid', 'c0000000-0000-4000-8000-0000000000a1', 'kg', 4, 'P-RCV') returning id)
  select 1 from c;
  insert into public.ing_allocations (container_id, requirement_id, qty_allocated)
  values ((select id from public.ing_containers where supplier_lot = 'P-RCV'), 'e0000000-0000-4000-8000-00000000000a', 4)
$s$, 'job line is for');

select proof_tmp.t('I5', 'rename a reserved container to the other ingredient', :staff, $s$
  with u as (
    update public.ing_containers set ingredient = 'PROOF Allen Mango AF19035'
     where supplier_lot = 'P-CIT' returning 1)
  select proof_tmp.must((select count(*) from u) = 1, 'update matched no row')
$s$, 'reserv');

select proof_tmp.t('I6', 'rename a job line that has stock reserved for it', :staff, $s$
  with u as (
    update public.ing_requirements set ingredient = 'PROOF Allen Mango AF19035'
     where id = 'e0000000-0000-4000-8000-00000000000c' returning 1)
  select proof_tmp.must((select count(*) from u) = 1, 'update matched no row')
$s$, 'reserv');

select proof_tmp.t('I7', 'move a job line to another client after client stock was reserved for it', :staff, $s$
  insert into public.ing_allocations (container_id, requirement_id, qty_allocated)
  values ((select id from public.ing_containers where supplier_lot = 'P-MANGO'), 'e0000000-0000-4000-8000-00000000000a', 1);
  update public.ing_requirements set client_id = 'c0000000-0000-4000-8000-0000000000b1',
                                     project_id = 'd0000000-0000-4000-8000-0000000000b1'
   where id = 'e0000000-0000-4000-8000-00000000000a'
$s$, 'reserv');

select proof_tmp.t('I8', 'rename a container with no reservations (must work)', :staff, $s$
  with u as (
    update public.ing_containers set ingredient = 'PROOF Sucralose (Tate)'
     where supplier_lot = 'P-SUC' returning 1)
  select proof_tmp.must((select count(*) from u) = 1, 'update matched no row')
$s$, 'ok');

-- ── R: release gate ─────────────────────────────────────────────────────────
select proof_tmp.t('R0', 'staff receives release fixtures: unchecked, failed, partly checked, passed, needs COA', :staff, $s$
  insert into public.ing_containers (ingredient, unit, qty_received, supplier_lot, identity_ok, packing_slip_ok, condition_ok) values
    ('PROOF Release', 'kg', 1, 'P-UNCHK', null, null, null),
    ('PROOF Release', 'kg', 1, 'P-FAIL',  true, true, false),
    ('PROOF Release', 'kg', 1, 'P-PART',  true, null, true),
    ('PROOF Release', 'kg', 1, 'P-PASS',  true, true, true);
  insert into public.ing_containers (ingredient, unit, qty_received, supplier_lot, identity_ok, packing_slip_ok, condition_ok, docs_required)
  values ('PROOF Release', 'kg', 1, 'P-COA', true, true, true, '{coa}')
$s$, 'ok');

select proof_tmp.t('R1', 'release with NO checks recorded', :staff, $s$
  insert into public.ing_events (container_id, kind)
  values ((select id from public.ing_containers where supplier_lot = 'P-UNCHK'), 'release')
$s$, 'cannot release');

select proof_tmp.t('R2', 'release with a FAILED condition check', :staff, $s$
  insert into public.ing_events (container_id, kind)
  values ((select id from public.ing_containers where supplier_lot = 'P-FAIL'), 'release')
$s$, 'cannot release');

select proof_tmp.t('R3', 'release with the packing slip check not done', :staff, $s$
  insert into public.ing_events (container_id, kind)
  values ((select id from public.ing_containers where supplier_lot = 'P-PART'), 'release')
$s$, 'cannot release');

select proof_tmp.t('R4', 'use material that was never released', :staff, $s$
  insert into public.ing_events (container_id, kind, qty)
  values ((select id from public.ing_containers where supplier_lot = 'P-UNCHK'), 'use', 0.1)
$s$, 'on hold');

select proof_tmp.t('R5', 'release with all three checks passed (must work)', :staff, $s$
  insert into public.ing_events (container_id, kind)
  values ((select id from public.ing_containers where supplier_lot = 'P-PASS'), 'release');
  select proof_tmp.must((select status from public.ing_containers where supplier_lot = 'P-PASS') = 'available', 'not available')
$s$, 'ok');

select proof_tmp.t('R6', 'mark a released container''s check as failed without putting it on hold', :staff, $s$
  with u as (
    update public.ing_containers set condition_ok = false where supplier_lot = 'P-PASS' returning 1)
  select proof_tmp.must((select count(*) from u) = 1, 'update matched no row')
$s$, 'on hold');

select proof_tmp.t('R7', 'record the missing check on hold, and it lands in the history (must work)', :staff, $s$
  update public.ing_containers set packing_slip_ok = true where supplier_lot = 'P-PART';
  select proof_tmp.must(exists (select 1 from public.ing_events e join public.ing_containers c on c.id = e.container_id
     where c.supplier_lot = 'P-PART' and e.kind = 'inspect' and e.created_by = 'a0000000-0000-4000-8000-0000000000a1'
       and e.note ~ 'Packing slip: pass'), 'no inspect event');
  insert into public.ing_events (container_id, kind)
  values ((select id from public.ing_containers where supplier_lot = 'P-PART'), 'release')
$s$, 'ok');

select proof_tmp.t('R8', 'write an inspect event by hand', :staff, $s$
  insert into public.ing_events (container_id, kind, note)
  values ((select id from public.ing_containers where supplier_lot = 'P-UNCHK'), 'inspect', 'Identity: pass')
$s$, 'written by the system');

select proof_tmp.t('R9', 'release when a COA is required and not attached', :staff, $s$
  insert into public.ing_events (container_id, kind)
  values ((select id from public.ing_containers where supplier_lot = 'P-COA'), 'release')
$s$, 'coa');

select proof_tmp.t('R10', 'release once the required COA is attached (must work)', :staff, $s$
  insert into public.ing_documents (container_id, kind, path)
  select id, 'coa', 'containers/' || id || '/coa.pdf' from public.ing_containers where supplier_lot = 'P-COA';
  insert into public.ing_events (container_id, kind)
  values ((select id from public.ing_containers where supplier_lot = 'P-COA'), 'release')
$s$, 'ok');

select proof_tmp.t('R11', 'delete the required COA from a released container', :staff, $s$
  with u as (
    delete from public.ing_documents d using public.ing_containers c
     where c.id = d.container_id and c.supplier_lot = 'P-COA' and d.kind = 'coa' returning 1)
  select proof_tmp.must((select count(*) from u) = 1, 'delete matched no row')
$s$, 'requires it');

select proof_tmp.t('R12', 'drop a document requirement after release', :staff, $s$
  with u as (
    update public.ing_containers set docs_required = '{}' where supplier_lot = 'P-COA' returning 1)
  select proof_tmp.must((select count(*) from u) = 1, 'update matched no row')
$s$, 'on hold');

-- ── W: warehouse role ───────────────────────────────────────────────────────
select proof_tmp.t('W1', 'warehouse reads reservations', :wh, $s$
  select proof_tmp.must((select count(*) from public.ing_allocations) = 0, 'warehouse sees reservations')
$s$, 'ok');

select proof_tmp.t('W2', 'warehouse reads job ingredient lines', :wh, $s$
  select proof_tmp.must((select count(*) from public.ing_requirements) = 0, 'warehouse sees job lines')
$s$, 'ok');

select proof_tmp.t('W3', 'warehouse still sees the containers it handles (must work)', :wh, $s$
  select proof_tmp.must((select count(*) from public.ing_containers where supplier_lot like 'P-%') > 0, 'no containers')
$s$, 'ok');

-- P-CIT holds 5 kg with 2 kg reserved for the citric line (I2). Staff release
-- it; then warehouse, who cannot see that reservation, tries to take 4 kg as
-- unreserved stock. The guard must still count the 2 kg.
select proof_tmp.t('W4a', 'staff releases the checked citric acid (must work)', :staff, $s$
  insert into public.ing_events (container_id, kind)
  values ((select id from public.ing_containers where supplier_lot = 'P-CIT'), 'release')
$s$, 'ok');

select proof_tmp.t('W4', 'warehouse takes reserved stock as if it were free', :wh, $s$
  insert into public.ing_events (container_id, kind, qty)
  values ((select id from public.ing_containers where supplier_lot = 'P-CIT'), 'use', 4)
$s$, 'unreserved');

select proof_tmp.t('W4b', 'staff uses 1 kg against the citric reservation (must work)', :staff, $s$
  insert into public.ing_events (container_id, kind, qty, allocation_id)
  select a.container_id, 'use', 1, a.id from public.ing_allocations a join public.ing_containers c on c.id = a.container_id
   where c.supplier_lot = 'P-CIT';
  select proof_tmp.must((select qty_remaining from public.ing_containers where supplier_lot = 'P-CIT') = 4, 'qty not 4')
$s$, 'ok');

select proof_tmp.t('W5', 'warehouse reserves stock for a job', :wh, $s$
  insert into public.ing_allocations (container_id, requirement_id, qty_allocated)
  values ((select id from public.ing_containers where supplier_lot = 'P-SUC'), 'e0000000-0000-4000-8000-00000000000d', 1)
$s$, 'row-level security|violates|job line not found');

select proof_tmp.t('W6', 'warehouse renames a reserved container it cannot see the reservation of', :wh, $s$
  with u as (
    update public.ing_containers set ingredient = 'PROOF Allen Mango AF19035'
     where supplier_lot = 'P-CIT2' returning 1)
  select proof_tmp.must((select count(*) from u) = 1, 'update matched no row')
$s$, 'reserv');

-- ── X: self-registered stranger ─────────────────────────────────────────────
select proof_tmp.t('X1', 'stranger reads containers, events, reservations, lines', :anyone, $s$
  select proof_tmp.must((select count(*) from public.ing_containers) + (select count(*) from public.ing_events)
    + (select count(*) from public.ing_allocations) + (select count(*) from public.ing_requirements) = 0, 'stranger sees rows')
$s$, 'ok');

select proof_tmp.t('X2', 'stranger receives a container', :anyone, $s$
  insert into public.ing_containers (ingredient, unit, qty_received) values ('PROOF x', 'kg', 1)
$s$, 'row-level security|violates');

select proof_tmp.t('X3', 'stranger asks for the reserved total of a container', :anyone, $s$
  select public.ing_open_reserved((select id from public.ing_containers limit 1))
$s$, 'not permitted|permission denied');

\o
select n, id, verdict, assertion, observed from proof_tmp.result order by n;
select count(*) filter (where verdict = 'FAIL') as failures, count(*) as checks from proof_tmp.result;

rollback;
