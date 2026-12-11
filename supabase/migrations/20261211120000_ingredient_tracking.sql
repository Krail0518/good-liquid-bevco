-- ════════════════════════════════════════════════════════════════
-- Ingredient receiving and container tracking (QR per container)
-- ════════════════════════════════════════════════════════════════
-- Every physical box, bag, pail or bottle of ingredient that arrives gets ONE
-- row in ing_containers and a QR label (GL-000142) that links to the live
-- record. Receive once, then scan to find, move, open, use or empty it.
--
-- THE TWO OPERATING RULES ARE ENFORCED HERE, NOT IN THE PAGE
-- ----------------------------------------------------------
-- 1. "Every move or withdrawal gets recorded." Staff hold NO update grant on a
--    container's quantity, status, location or opened time. The only way to
--    change them is to INSERT an ing_events row; a trigger applies it. So the
--    event log is not a log that the page remembers to write: it is the only
--    door, and a stale QR record cannot happen by someone skipping a step.
--    ing_events is append-only (no update, delete or truncate, owner aside).
--
-- 2. "Track shared stock separately from client allocations." A container is
--    owned by a client (client_id) or is Good Liquid shared stock (client_id
--    NULL, e.g. a bag of citric acid). Jobs reserve quantity from containers
--    through ing_allocations. The open reservations on a container can never
--    exceed what is left in it, so the same kilo cannot be counted for two
--    jobs. A client-owned container can only be reserved for that client's
--    jobs.
--
-- Job dashboard statuses Needed / Ordered are stored (ing_requirements.
-- order_status). Partially received / Received - hold / Available / Depleted
-- are DERIVED from allocations and container status in the page, never
-- stored, so they cannot drift from the containers.
--
-- WHO CAN SEE IT
-- --------------
-- Staff only, two layers as every phase-1 table: a permissive is_gl_staff()
-- policy plus the restrictive "gl tenant guard". Portal customers and
-- self-registered users hold NO policy, so they read zero rows. These rows put
-- every client's ingredients and job quantities side by side; if the portal
-- ever shows a client their own materials, that is a NEW policy scoped to
-- current_customer_client_id(), reviewed on its own.
--
-- ing_requirements is also refused to the warehouse role ("gl warehouse
-- guard", as 20260817000000): ingredient + quantity per job is formula-shaped,
-- and formulas are blocked from that role by owner decision (2026-08-17).
-- Containers, events, locations and documents stay readable to the warehouse
-- role: they physically receive and move these boxes, the same as the GMP
-- receiving form they already fill in. ing_allocations carries the same
-- warehouse guard (a reservation names a job line, and its quantity is the
-- job's demand). The triggers still need the reserved total for every caller,
-- or hiding the rows would make that total zero and switch the limit off, so
-- they read it through ing_open_reserved() / ing_container_reserved():
-- SECURITY DEFINER, staff only, returning one number or one yes/no per
-- container and never a row. The page itself is not offered to the warehouse
-- role (permissions-service.js).
--
-- REVIEW FIXES (Codex, 2026-12-11), enforced here and not only in the page
-- ------------------------------------------------------------------------
-- A. The right ingredient. A reservation is refused unless the container and
--    the job line name the same ingredient. The matching rule is
--    ing_ingredient_key(): the name with letter case and repeated or edge
--    spaces ignored, nothing else ("Citric acid" = "citric  ACID", but
--    "Citric acid anhydrous" is a different ingredient). Once stock is
--    reserved, the container's ingredient and the job line's ingredient, unit
--    type, client and job are fixed, so a rename cannot undo the check.
-- B. Release needs passed checks. identity_ok, packing_slip_ok and
--    condition_ok are NULL = not checked, true = passed, false = failed. A
--    release is refused unless all three are true, and unless a COA is
--    attached when the container is marked coa_required. Owner decision
--    (2026-12-11): every ingredient needs a COA, so coa_required defaults to
--    true; it can be overridden per container, and only with a written
--    reason (coa_override_reason), which goes into the history. Inspection
--    results can change only while the
--    container is on hold, every change is written to the history as an
--    'inspect' event, and documents cannot be deleted (no delete grant on
--    ing_documents, no update or delete on the bucket).
--
-- ROLLBACK:
--   drop table if exists public.ing_documents, public.ing_events,
--     public.ing_allocations, public.ing_requirements, public.ing_containers,
--     public.ing_locations cascade;
--   drop sequence if exists public.ing_container_code_seq;
--   drop function if exists public.ing_unit_dim(text), public.ing_guard_container(),
--     public.ing_after_container_insert(), public.ing_guard_event(),
--     public.ing_apply_event(), public.ing_events_append_only(),
--     public.ing_guard_allocation(), public.ing_guard_requirement(),
--     public.ing_after_container_update(), public.ing_open_reserved(uuid),
--     public.ing_container_reserved(uuid), public.ing_ingredient_key(text),
--     public.ing_inspection_text(boolean, boolean, boolean, boolean, text);
--   drop policy if exists "ingredient-docs staff read" on storage.objects;
--   drop policy if exists "ingredient-docs staff upload" on storage.objects;
--   delete from storage.objects where bucket_id = 'ingredient-docs';
--   delete from storage.buckets where id = 'ingredient-docs';
--   delete from public.user_permissions where component_id = 'page.ingredients';
--   delete from public.permission_components where id = 'page.ingredients';
--   Reverting destroys every container record, its movement history and the
--   attached label photos, packing slips and COAs. Export them first. Nothing
--   outside ing_* reads these tables.

set search_path = public, extensions;

-- ────────────────────────────────────────────────────────────────
-- Units: quantities convert within a dimension (kg <-> lb), never across.
-- ────────────────────────────────────────────────────────────────
create or replace function public.ing_unit_dim(u text)
returns text
language sql immutable
set search_path = pg_catalog
as $fn$
  select case
    when u in ('g','kg','lb','oz') then 'mass'
    when u in ('mL','L','gal')     then 'volume'
    when u = 'each'                then 'count'
  end;
$fn$;
grant execute on function public.ing_unit_dim(text) to authenticated;
revoke all on function public.ing_unit_dim(text) from anon, public;

-- The ingredient matching rule (review fix A): case and spacing do not make a
-- different ingredient; any other difference does. Runs of whitespace (tabs,
-- newlines too) become one space first, then the ends are trimmed. The page
-- applies the same rule (ingKey in ingredients.js) to filter its choices.
create or replace function public.ing_ingredient_key(t text)
returns text
language sql immutable
set search_path = pg_catalog
as $fn$
  select lower(btrim(regexp_replace(t, '\s+', ' ', 'g')));
$fn$;
grant execute on function public.ing_ingredient_key(text) to authenticated;
revoke all on function public.ing_ingredient_key(text) from anon, public;

-- One line for the history: what receiving recorded for each check, and
-- whether the COA is required or was overridden (with the reason).
create or replace function public.ing_inspection_text(p_identity boolean, p_slip boolean, p_cond boolean, p_coa boolean, p_override text)
returns text
language sql immutable
set search_path = pg_catalog
as $fn$
  select 'Identity ' || case p_identity when true then 'passed' when false then 'FAILED' else 'not checked' end
      || ' · Packing slip ' || case p_slip when true then 'passed' when false then 'FAILED' else 'not checked' end
      || ' · Condition ' || case p_cond when true then 'passed' when false then 'FAILED' else 'not checked' end
      || case when p_coa then ' · COA required' else ' · COA override: ' || coalesce(p_override, '(no reason)') end;
$fn$;
grant execute on function public.ing_inspection_text(boolean, boolean, boolean, boolean, text) to authenticated;
revoke all on function public.ing_inspection_text(boolean, boolean, boolean, boolean, text) from anon, public;

-- ────────────────────────────────────────────────────────────────
-- Storage locations (shelf, rack, cooler, pallet position)
-- ────────────────────────────────────────────────────────────────
create table public.ing_locations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique check (length(btrim(name)) between 1 and 80),
  kind        text not null default 'shelf'
                check (kind in ('shelf','rack','cooler','freezer','pallet','quarantine','other')),
  active      boolean not null default true,
  notes       text check (length(notes) <= 500),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ────────────────────────────────────────────────────────────────
-- Containers: one row per physical box / bag / pail / bottle
-- ────────────────────────────────────────────────────────────────
create sequence public.ing_container_code_seq;

create table public.ing_containers (
  id                  uuid primary key default gen_random_uuid(),
  -- Assigned by ing_guard_container() on insert, never by the caller.
  container_code      text not null unique
                        check (container_code ~ '^GL-[0-9]{6,}$'),
  ingredient          text not null check (length(btrim(ingredient)) between 1 and 200),
  ingredient_key      text generated always as (public.ing_ingredient_key(ingredient)) stored,
  supplier            text check (length(supplier) <= 200),
  supplier_item_code  text check (length(supplier_item_code) <= 100),
  supplier_lot        text check (length(supplier_lot) <= 100),
  expiry_date         date,
  retest_date         date,
  -- NULL = Good Liquid shared stock. Shared stock has no single job: jobs
  -- reserve from it through ing_allocations.
  client_id           uuid references public.clients(id) on delete restrict,
  project_id          uuid,
  contents            text check (length(contents) <= 200),     -- "2 x 1 kg bottles"
  unit                text not null check (public.ing_unit_dim(unit) is not null),
  qty_received        numeric(14,3) not null check (qty_received > 0),
  qty_remaining       numeric(14,3) not null check (qty_remaining >= 0),
  status              text not null default 'hold'
                        check (status in ('hold','available','depleted','rejected','discarded')),
  location_id         uuid references public.ing_locations(id) on delete restrict,
  opened_at           timestamptz,
  -- Receiving checks: NULL = not checked, true = passed, false = failed.
  -- Release needs all three true (ing_guard_event).
  identity_ok         boolean,
  packing_slip_ok     boolean,
  condition_ok        boolean,
  -- This container may not be released until a COA is attached. Every
  -- ingredient needs one (owner, 2026-12-11); turning it off is an override
  -- that must give a reason.
  coa_required        boolean not null default true,
  coa_override_reason text check (length(coa_override_reason) <= 500),
  inspection_notes    text check (length(inspection_notes) <= 1000),
  notes               text check (length(notes) <= 1000),
  received_by         uuid default auth.uid() references public.profiles(id),
  received_at         timestamptz not null default now(),
  released_by         uuid references public.profiles(id),
  released_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  -- The job must be one of the owning client's projects. MATCH SIMPLE skips a
  -- composite FK when any column is NULL, so shared stock (client NULL) with a
  -- project would go unchecked: the CHECK closes that.
  constraint ing_containers_job_fk foreign key (project_id, client_id)
    references public.projects (id, client_id) on delete restrict,
  constraint ing_containers_job_needs_client check (project_id is null or client_id is not null),
  constraint ing_containers_coa_override_reason check (coa_required or length(btrim(coalesce(coa_override_reason, ''))) > 0)
);
create index ing_containers_client_idx on public.ing_containers (client_id);
create index ing_containers_key_idx on public.ing_containers (ingredient_key);
create index ing_containers_live_idx on public.ing_containers (status)
  where status in ('hold','available');

-- ────────────────────────────────────────────────────────────────
-- Job requirements (the job dashboard lines)
-- ────────────────────────────────────────────────────────────────
create table public.ing_requirements (
  id              uuid primary key default gen_random_uuid(),
  project_id      uuid not null,
  client_id       uuid not null references public.clients(id) on delete restrict,
  ingredient      text not null check (length(btrim(ingredient)) between 1 and 200),
  ingredient_key  text generated always as (public.ing_ingredient_key(ingredient)) stored,
  required_qty    numeric(14,3) not null check (required_qty > 0),
  unit            text not null check (public.ing_unit_dim(unit) is not null),
  -- Only the pre-arrival states are stored. Everything after arrival is
  -- derived from the containers reserved for this line.
  order_status    text not null default 'needed' check (order_status in ('needed','ordered')),
  supplier        text check (length(supplier) <= 200),
  po_number       text check (length(po_number) <= 100),
  expected_date   date,
  notes           text check (length(notes) <= 1000),
  created_by      uuid default auth.uid() references public.profiles(id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint ing_requirements_job_fk foreign key (project_id, client_id)
    references public.projects (id, client_id) on delete restrict
);
create index ing_requirements_project_idx on public.ing_requirements (project_id);

-- ────────────────────────────────────────────────────────────────
-- Allocations: quantity of a container reserved for a job line
-- ────────────────────────────────────────────────────────────────
-- Quantities are in the CONTAINER's unit. open = qty_allocated - qty_used.
create table public.ing_allocations (
  id              uuid primary key default gen_random_uuid(),
  container_id    uuid not null references public.ing_containers(id) on delete restrict,
  requirement_id  uuid not null references public.ing_requirements(id) on delete restrict,
  qty_allocated   numeric(14,3) not null check (qty_allocated >= 0),
  qty_used        numeric(14,3) not null default 0 check (qty_used >= 0),
  created_by      uuid default auth.uid() references public.profiles(id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint ing_allocations_used_le_alloc check (qty_used <= qty_allocated),
  unique (container_id, requirement_id)
);
create index ing_allocations_req_idx on public.ing_allocations (requirement_id);

-- ────────────────────────────────────────────────────────────────
-- Events: the append-only history, and the ONLY way a container changes
-- ────────────────────────────────────────────────────────────────
create table public.ing_events (
  id              uuid primary key default gen_random_uuid(),
  container_id    uuid not null references public.ing_containers(id) on delete restrict,
  kind            text not null check (kind in
                    ('receive','inspect','move','open','use','adjust','release','hold','reject','discard','label')),
  -- use: amount taken out. adjust: the new counted total. Container's unit.
  qty             numeric(14,3) check (qty is null or qty >= 0),
  to_location_id  uuid references public.ing_locations(id) on delete restrict,
  allocation_id   uuid references public.ing_allocations(id) on delete restrict,
  note            text check (length(note) <= 1000),
  -- Snapshot after the event, written by trigger. What the record said at
  -- every point in time, without replaying the log.
  qty_after       numeric(14,3),
  status_after    text,
  location_after  uuid,
  created_by      uuid default auth.uid() references public.profiles(id),
  created_at      timestamptz not null default now()
);
create index ing_events_container_idx on public.ing_events (container_id, created_at);

-- ────────────────────────────────────────────────────────────────
-- Supporting documents: label photo, packing slip, COA
-- ────────────────────────────────────────────────────────────────
create table public.ing_documents (
  id            uuid primary key default gen_random_uuid(),
  container_id  uuid not null references public.ing_containers(id) on delete restrict,
  kind          text not null check (kind in ('label_photo','packing_slip','coa','other')),
  path          text not null check (path ~ '^containers/[0-9a-f-]{36}/'),
  filename      text check (length(filename) <= 200),
  uploaded_by   uuid default auth.uid() references public.profiles(id),
  created_at    timestamptz not null default now()
);
create index ing_documents_container_idx on public.ing_documents (container_id);

-- ════════════════════════════════════════════════════════════════
-- Reserved totals for the triggers (see WHO CAN SEE IT)
-- ════════════════════════════════════════════════════════════════
-- SECURITY DEFINER so a caller who cannot see reservation rows (the warehouse
-- role) is still held to them. Staff and service role only; anyone else is
-- refused rather than given a zero, because a zero would read as "nothing
-- reserved" and switch the limit off.
create or replace function public.ing_open_reserved(p_container uuid)
returns numeric
language plpgsql stable
security definer
set search_path = public, pg_temp
as $fn$
begin
  if not public.is_gl_staff() and auth.role() is distinct from 'service_role' then
    raise exception 'Not permitted.';
  end if;
  return (select coalesce(sum(qty_allocated - qty_used), 0)
            from public.ing_allocations where container_id = p_container);
end;
$fn$;

create or replace function public.ing_container_reserved(p_container uuid)
returns boolean
language plpgsql stable
security definer
set search_path = public, pg_temp
as $fn$
begin
  if not public.is_gl_staff() and auth.role() is distinct from 'service_role' then
    raise exception 'Not permitted.';
  end if;
  return exists (select 1 from public.ing_allocations where container_id = p_container);
end;
$fn$;
grant execute on function public.ing_open_reserved(uuid)      to authenticated;
grant execute on function public.ing_container_reserved(uuid) to authenticated;
revoke all on function public.ing_open_reserved(uuid)      from anon, public;
revoke all on function public.ing_container_reserved(uuid) from anon, public;

-- ════════════════════════════════════════════════════════════════
-- Triggers
-- ════════════════════════════════════════════════════════════════

-- Container insert: the server decides the code, the starting quantity, the
-- status (always HOLD: released is a separate, deliberate act) and who
-- received it. Column grants already keep these out of a client's insert;
-- this makes it true for any caller that is not the table owner.
-- Container update: identity of the stock (code, owner, unit, received
-- quantity) is permanent, so a record cannot be re-pointed at another client.
-- The ingredient is fixed once any job has reserved from it (fix A), and the
-- receiving checks change only while the container is on hold (fix B).
create or replace function public.ing_guard_container()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if tg_op = 'INSERT' then
    new.container_code := 'GL-' || lpad(nextval('public.ing_container_code_seq')::text, 6, '0');
    new.qty_remaining := new.qty_received;
    new.status := 'hold';
    new.opened_at := null;
    new.released_by := null;
    new.released_at := null;
    new.received_by := auth.uid();
    new.received_at := now();
    if new.location_id is not null and not exists (
      select 1 from public.ing_locations where id = new.location_id and active) then
      raise exception 'That location is not active.';
    end if;
    return new;
  end if;
  if new.container_code is distinct from old.container_code
     or new.client_id is distinct from old.client_id
     or new.unit is distinct from old.unit
     or new.qty_received is distinct from old.qty_received
     or new.received_at is distinct from old.received_at
     or new.received_by is distinct from old.received_by then
    raise exception 'Container code, owner, unit, received quantity and receipt are permanent. Discard and re-receive instead.';
  end if;
  -- Nested, not AND: SQL does not promise to evaluate the cheap test first.
  if public.ing_ingredient_key(new.ingredient) is distinct from public.ing_ingredient_key(old.ingredient) then
    if public.ing_container_reserved(old.id) then
      raise exception 'Container % is reserved for a job, so its ingredient cannot change. Remove the reservations first.', old.container_code;
    end if;
  end if;
  if (new.identity_ok, new.packing_slip_ok, new.condition_ok, new.coa_required, new.coa_override_reason, new.inspection_notes)
     is distinct from (old.identity_ok, old.packing_slip_ok, old.condition_ok, old.coa_required, old.coa_override_reason, old.inspection_notes)
     and old.status <> 'hold' then
    raise exception 'Container % is %. Receiving checks can only be changed while it is on hold.', old.container_code, old.status;
  end if;
  return new;
end;
$fn$;

-- Every container starts its history with a receive event.
create or replace function public.ing_after_container_insert()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  insert into public.ing_events (container_id, kind, qty, to_location_id, note)
  values (new.id, 'receive', new.qty_received, new.location_id,
          public.ing_inspection_text(new.identity_ok, new.packing_slip_ok, new.condition_ok, new.coa_required, new.coa_override_reason));
  return null;
end;
$fn$;

-- A change to the receiving checks is part of the record: who, when, what.
create or replace function public.ing_after_container_update()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if (new.identity_ok, new.packing_slip_ok, new.condition_ok, new.coa_required, new.coa_override_reason, new.inspection_notes)
     is distinct from (old.identity_ok, old.packing_slip_ok, old.condition_ok, old.coa_required, old.coa_override_reason, old.inspection_notes) then
    insert into public.ing_events (container_id, kind, note)
    values (new.id, 'inspect',
            left(public.ing_inspection_text(new.identity_ok, new.packing_slip_ok, new.condition_ok, new.coa_required, new.coa_override_reason)
                 || coalesce(' · ' || nullif(btrim(new.inspection_notes), ''), ''), 1000));
  end if;
  return null;
end;
$fn$;

-- Validates an event and computes the after-snapshot. Runs as the CALLER, so
-- it only sees rows RLS lets the caller see. Locks the container so two
-- people scanning the same box at once apply in order.
create or replace function public.ing_guard_event()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
declare
  c        public.ing_containers%rowtype;
  a        public.ing_allocations%rowtype;
  v_open   numeric;
  v_missing text[];
begin
  new.created_by := auth.uid();
  new.created_at := now();
  new.note := nullif(btrim(coalesce(new.note, '')), '');

  if new.kind in ('receive','inspect') and pg_trigger_depth() < 2 then
    raise exception 'The % event is written by the system, not by hand.', new.kind;
  end if;

  select * into c from public.ing_containers where id = new.container_id for update;
  if not found then
    raise exception 'Container not found.';
  end if;

  -- Only a use or a count needs the reserved total. Reading it costs a staff
  -- check, so it is not read for receive, inspect or label (written by the
  -- system, or by the table owner on a direct connection).
  if new.kind in ('use','adjust') then
    v_open := public.ing_open_reserved(c.id);
  end if;

  new.qty_after := c.qty_remaining;
  new.status_after := c.status;
  new.location_after := c.location_id;

  if c.status in ('rejected','discarded') and new.kind <> 'label' then
    raise exception 'Container % is %; nothing more can be recorded on it.', c.container_code, c.status;
  end if;
  if c.status = 'depleted' and new.kind not in ('adjust','discard','label','move') then
    raise exception 'Container % is empty. Record a count (adjust) if stock was found.', c.container_code;
  end if;

  if new.kind in ('reject','discard','adjust') and new.note is null then
    raise exception 'Give a reason for this %.', new.kind;
  end if;
  if new.allocation_id is not null and new.kind <> 'use' then
    raise exception 'Only a use names a job reservation.';
  end if;

  case new.kind
    when 'receive', 'inspect', 'label' then
      null;
    when 'move' then
      if new.to_location_id is null then
        raise exception 'Choose where it is going.';
      end if;
      if not exists (select 1 from public.ing_locations where id = new.to_location_id and active) then
        raise exception 'That location is not active.';
      end if;
      if new.to_location_id is not distinct from c.location_id then
        raise exception 'It is already there.';
      end if;
      new.location_after := new.to_location_id;
    when 'open' then
      if c.opened_at is not null then
        raise exception 'Container % was already opened.', c.container_code;
      end if;
    when 'use' then
      if coalesce(new.qty, 0) <= 0 then
        raise exception 'Enter how much was taken.';
      end if;
      if c.status <> 'available' then
        raise exception 'Container % is on hold. Release it before using it.', c.container_code;
      end if;
      if new.qty > c.qty_remaining then
        raise exception 'Only % % is left in %.', c.qty_remaining, c.unit, c.container_code;
      end if;
      if new.allocation_id is not null then
        select * into a from public.ing_allocations where id = new.allocation_id for update;
        if not found or a.container_id <> c.id then
          raise exception 'That reservation is not on this container.';
        end if;
        if new.qty > a.qty_allocated - a.qty_used then
          raise exception 'Only % % is reserved for that job here. Increase the reservation first.',
            a.qty_allocated - a.qty_used, c.unit;
        end if;
      elsif new.qty > c.qty_remaining - v_open then
        raise exception 'Only % % here is unreserved; the rest is reserved for jobs. Use it against a job, or release a reservation.',
          greatest(c.qty_remaining - v_open, 0), c.unit;
      end if;
      new.qty_after := c.qty_remaining - new.qty;
      if new.qty_after = 0 then new.status_after := 'depleted'; end if;
    when 'adjust' then
      if new.qty is null then
        raise exception 'Enter the counted quantity.';
      end if;
      if new.qty < v_open then
        raise exception '% % is reserved for jobs on this container; reduce those reservations before counting it lower.', v_open, c.unit;
      end if;
      new.qty_after := new.qty;
      if new.qty = 0 then new.status_after := 'depleted';
      elsif c.status = 'depleted' then new.status_after := 'available';
      end if;
    when 'release' then
      if c.status <> 'hold' then
        raise exception 'Only a container on hold can be released.';
      end if;
      v_missing := array_remove(array[
        case when c.identity_ok is null then 'identity not checked'
             when not c.identity_ok then 'identity FAILED' end,
        case when c.packing_slip_ok is null then 'packing slip not checked'
             when not c.packing_slip_ok then 'packing slip FAILED' end,
        case when c.condition_ok is null then 'condition not checked'
             when not c.condition_ok then 'condition FAILED' end,
        case when c.coa_required and not exists (
               select 1 from public.ing_documents where container_id = c.id and kind = 'coa')
             then 'COA required but not attached' end
      ], null);
      if cardinality(v_missing) > 0 then
        raise exception 'Container % cannot be released: %.', c.container_code, array_to_string(v_missing, '; ');
      end if;
      new.status_after := 'available';
    when 'hold' then
      if c.status <> 'available' then
        raise exception 'Only an available container can be put on hold.';
      end if;
      new.status_after := 'hold';
    when 'reject' then
      if c.status <> 'hold' then
        raise exception 'Only a container on hold (not yet released) can be rejected. Put it on hold first.';
      end if;
      new.status_after := 'rejected';
    when 'discard' then
      new.qty_after := 0;
      new.status_after := 'discarded';
  end case;
  return new;
end;
$fn$;

-- Applies an event to its container. SECURITY DEFINER because staff hold no
-- update grant on the columns it changes: that is the point (rule 1 above).
-- It only ever writes what ing_guard_event() computed for this row, and it
-- refuses anyone who is not staff even though RLS has already done so.
create or replace function public.ing_apply_event()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  if new.kind in ('receive','inspect','label') then
    return null;
  end if;
  if not public.is_gl_staff() and auth.role() is distinct from 'service_role' then
    raise exception 'Not permitted.';
  end if;

  if new.kind = 'use' and new.allocation_id is not null then
    update public.ing_allocations set qty_used = qty_used + new.qty where id = new.allocation_id;
  end if;

  update public.ing_containers set
    qty_remaining = new.qty_after,
    status        = new.status_after,
    location_id   = new.location_after,
    opened_at     = case when new.kind = 'open' then new.created_at else opened_at end,
    released_by   = case when new.kind = 'release' then new.created_by else released_by end,
    released_at   = case when new.kind = 'release' then new.created_at else released_at end
  where id = new.container_id;

  -- Stock that is rejected or thrown away can no longer cover a job: close
  -- every open reservation on it at what was actually used.
  if new.kind in ('reject','discard') then
    update public.ing_allocations set qty_allocated = qty_used
     where container_id = new.container_id and qty_allocated <> qty_used;
  end if;
  return null;
end;
$fn$;

create or replace function public.ing_events_append_only()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  raise exception 'The container history is append-only. Record a new event instead.';
end;
$fn$;

-- Reservations. Runs as the caller for inserts and edits from the page, and
-- inside ing_apply_event() when a use or a reject moves qty_used/allocated.
create or replace function public.ing_guard_allocation()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
declare
  c       public.ing_containers%rowtype;
  r       public.ing_requirements%rowtype;
  v_other numeric;
begin
  if tg_op = 'DELETE' then
    if old.qty_used > 0 then
      raise exception 'Some of this reservation was already used. Reduce it to % instead of removing it.', old.qty_used;
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' then
    new.qty_used := 0;
    new.created_by := auth.uid();
  elsif new.container_id is distinct from old.container_id
     or new.requirement_id is distinct from old.requirement_id then
    raise exception 'A reservation cannot be moved. Remove it and reserve again.';
  end if;

  select * into c from public.ing_containers where id = new.container_id for update;
  if not found then raise exception 'Container not found.'; end if;
  select * into r from public.ing_requirements where id = new.requirement_id;
  if not found then raise exception 'Job line not found.'; end if;

  -- Only checks that apply to a person reserving stock; a use or reject
  -- applied by ing_apply_event() only ever shrinks the open amount.
  if tg_op = 'INSERT' or new.qty_allocated > old.qty_allocated then
    if c.status not in ('hold','available') then
      raise exception 'Container % is %; it cannot be reserved.', c.container_code, c.status;
    end if;
    if c.client_id is not null and c.client_id <> r.client_id then
      raise exception 'Container % belongs to another client. Only that client''s jobs can use it.', c.container_code;
    end if;
    if public.ing_unit_dim(c.unit) <> public.ing_unit_dim(r.unit) then
      raise exception 'Container % is measured in %, the job line in %. They cannot be compared.', c.container_code, c.unit, r.unit;
    end if;
    if public.ing_ingredient_key(c.ingredient) <> public.ing_ingredient_key(r.ingredient) then
      raise exception 'Container % holds %, but the job line needs %. Only the same ingredient can be reserved.',
        c.container_code, c.ingredient, r.ingredient;
    end if;
    v_other := public.ing_open_reserved(c.id)
             - case when tg_op = 'UPDATE' then old.qty_allocated - old.qty_used else 0 end;
    if v_other + (new.qty_allocated - new.qty_used) > c.qty_remaining then
      raise exception 'Only % % of % is unreserved.', greatest(c.qty_remaining - v_other, 0), c.unit, c.container_code;
    end if;
  end if;
  return new;
end;
$fn$;

-- A job line that stock is reserved against keeps its ingredient, unit type,
-- client and job (fix A): otherwise a rename would make a checked
-- reservation point at a different material.
create or replace function public.ing_guard_requirement()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if (public.ing_ingredient_key(new.ingredient) is distinct from public.ing_ingredient_key(old.ingredient)
      or public.ing_unit_dim(new.unit) is distinct from public.ing_unit_dim(old.unit)
      or new.client_id is distinct from old.client_id
      or new.project_id is distinct from old.project_id)
     and exists (select 1 from public.ing_allocations where requirement_id = old.id) then
    raise exception 'Stock is reserved for this job line, so its ingredient, unit type and job are fixed. Remove the reservations first, or add a new line.';
  end if;
  return new;
end;
$fn$;

create trigger ing_containers_guard before insert or update on public.ing_containers
  for each row execute function public.ing_guard_container();
create trigger ing_containers_receive after insert on public.ing_containers
  for each row execute function public.ing_after_container_insert();
create trigger ing_containers_inspect after update on public.ing_containers
  for each row execute function public.ing_after_container_update();
create trigger ing_requirements_guard before update on public.ing_requirements
  for each row execute function public.ing_guard_requirement();
create trigger ing_events_guard before insert on public.ing_events
  for each row execute function public.ing_guard_event();
create trigger ing_events_apply after insert on public.ing_events
  for each row execute function public.ing_apply_event();
create trigger ing_events_append_only before update or delete on public.ing_events
  for each row execute function public.ing_events_append_only();
create trigger ing_events_no_truncate before truncate on public.ing_events
  for each statement execute function public.ing_events_append_only();
create trigger ing_allocations_guard before insert or update or delete on public.ing_allocations
  for each row execute function public.ing_guard_allocation();

create trigger set_updated_at before update on public.ing_locations
  for each row execute function public.set_updated_at();
create trigger set_updated_at before update on public.ing_containers
  for each row execute function public.set_updated_at();
create trigger set_updated_at before update on public.ing_requirements
  for each row execute function public.set_updated_at();
create trigger set_updated_at before update on public.ing_allocations
  for each row execute function public.set_updated_at();

-- Trigger functions are not an API.
revoke all on function public.ing_guard_container()        from public, anon, authenticated;
revoke all on function public.ing_after_container_insert() from public, anon, authenticated;
revoke all on function public.ing_guard_event()            from public, anon, authenticated;
revoke all on function public.ing_apply_event()            from public, anon, authenticated;
revoke all on function public.ing_events_append_only()     from public, anon, authenticated;
revoke all on function public.ing_guard_allocation()       from public, anon, authenticated;
revoke all on function public.ing_guard_requirement()      from public, anon, authenticated;
revoke all on function public.ing_after_container_update() from public, anon, authenticated;

-- ════════════════════════════════════════════════════════════════
-- Grants + RLS: staff only, two layers
-- ════════════════════════════════════════════════════════════════
do $$
declare
  t text;
begin
  foreach t in array array['ing_locations','ing_containers','ing_requirements',
                           'ing_allocations','ing_events','ing_documents'] loop
    execute format('alter table public.%I enable row level security', t);
    -- authenticated too: Supabase's default privileges grant ALL on every new
    -- table to authenticated, which would make the column grants below
    -- meaningless (same lesson as 20260930120000).
    execute format('revoke all on public.%I from anon, authenticated, public', t);
    execute format(
      'create policy %I on public.%I for all to authenticated '
      || 'using (public.is_gl_staff()) with check (public.is_gl_staff())',
      t || ' staff all', t);
    execute format(
      'create policy "gl tenant guard" on public.%I as restrictive to authenticated '
      || 'using (public.is_gl_staff()) with check (public.is_gl_staff())', t);
  end loop;
  foreach t in array array['ing_requirements','ing_allocations'] loop
    execute format(
      'create policy "gl warehouse guard" on public.%I as restrictive to authenticated '
      || 'using (not public.gl_is_warehouse()) with check (not public.gl_is_warehouse())', t);
  end loop;
end $$;

grant select, insert, update on public.ing_locations to authenticated;

-- Containers: no update on quantity, status, location or opened time. Those
-- change only through ing_events. No delete: discard is the exit.
grant select on public.ing_containers to authenticated;
grant insert (ingredient, supplier, supplier_item_code, supplier_lot, expiry_date, retest_date,
              client_id, project_id, contents, unit, qty_received, location_id,
              identity_ok, packing_slip_ok, condition_ok, coa_required, coa_override_reason, inspection_notes, notes)
  on public.ing_containers to authenticated;
grant update (ingredient, supplier, supplier_item_code, supplier_lot, expiry_date, retest_date,
              project_id, contents, identity_ok, packing_slip_ok, condition_ok,
              coa_required, coa_override_reason, inspection_notes, notes)
  on public.ing_containers to authenticated;

grant select, insert, update, delete on public.ing_requirements to authenticated;

grant select, delete on public.ing_allocations to authenticated;
grant insert (container_id, requirement_id, qty_allocated) on public.ing_allocations to authenticated;
grant update (qty_allocated) on public.ing_allocations to authenticated;

grant select on public.ing_events to authenticated;
grant insert (container_id, kind, qty, to_location_id, allocation_id, note) on public.ing_events to authenticated;

-- No delete: a label photo, packing slip or COA is evidence for a release.
grant select on public.ing_documents to authenticated;
grant insert (container_id, kind, path, filename) on public.ing_documents to authenticated;

revoke all on sequence public.ing_container_code_seq from anon, authenticated, public;
grant usage on sequence public.ing_container_code_seq to authenticated;

-- ════════════════════════════════════════════════════════════════
-- Label photos, packing slips, COAs: private bucket, staff only
-- ════════════════════════════════════════════════════════════════
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('ingredient-docs', 'ingredient-docs', false, 26214400,
        array['application/pdf','image/jpeg','image/png','image/webp','image/heic','image/heif'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Read and upload only. No update or delete: the files are release evidence,
-- and the page uploads with upsert off.
create policy "ingredient-docs staff read" on storage.objects
  for select to authenticated
  using (bucket_id = 'ingredient-docs' and public.is_gl_staff());
create policy "ingredient-docs staff upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'ingredient-docs' and public.is_gl_staff());

-- ════════════════════════════════════════════════════════════════
-- The page on Users & Permissions (catalogue row, not a grant)
-- ════════════════════════════════════════════════════════════════
insert into public.permission_components (id, label, category, description, default_on, sort_order)
values ('page.ingredients', 'Ingredients', 'page', 'Ingredient receiving, QR container labels, job materials', true, 73)
on conflict (id) do nothing;

notify pgrst, 'reload schema';
