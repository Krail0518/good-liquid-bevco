-- Pallet storage moved from an outside warehouse (CONRI Services) to Good
-- Liquid's own floor space in the warehouse behind the building. We make the
-- pallet codes and move the pallets, so nothing has to be exported, scheduled
-- or confirmed with anyone.
--
-- 1. A move can go straight from draft to completed; no appointment needed.
-- 2. An item no longer has to be "exported" before its pallets go into storage.
-- 3. Messages and saved notes stop naming the old warehouse.
-- Unchanged: QA hold, one owner per move, one open move per pallet, receipt
-- counts, locked completed records, the append-only movement log, all grants
-- and policies. The codes 'conri' / 'to_conri_*' stay: wh_movements is
-- append-only and billing reads them. The CRM shows them as "Storage".
--
-- ROLLBACK: re-run wh_guard_transfer, wh_guard_line_insert, wh_after_transfer
-- and wh_check_lines_ready from 20260930120000_warehouse_storage.sql,
-- 20261008140620_warehouse_packaging.sql and
-- 20261018223546_warehouse_packaging_any_owner.sql (latest definition of each).
-- The note wording is not restored; it changes no behaviour.

create or replace function public.wh_check_lines_ready(p_transfer uuid, p_type text)
returns void language plpgsql set search_path to 'public', 'pg_temp' as $function$
declare
  r record;
begin
  if p_type <> 'to_conri_finished' then
    return;
  end if;
  for r in
    select p.pallet_tag, l.lot_number, l.qa_status
      from public.wh_transfer_lines tl
      join public.wh_pallets p on p.id = tl.pallet_id
      left join public.wh_lots l on l.id = p.lot_id
     where tl.transfer_id = p_transfer
  loop
    if r.lot_number is null then
      raise exception 'Pallet % has no lot. Finished goods need a QA-released lot.', r.pallet_tag;
    end if;
    if r.qa_status <> 'released' then
      raise exception 'Lot % (pallet %) is on QA hold. Release it before it goes into storage.', r.lot_number, r.pallet_tag;
    end if;
  end loop;
end;
$function$;

create or replace function public.wh_guard_transfer()
returns trigger language plpgsql set search_path to 'public', 'pg_temp' as $function$
declare
  v_lines integer;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then
      raise exception 'A transfer starts as a draft.';
    end if;
    return new;
  end if;
  if old.status in ('completed','cancelled') then
    if new.status is distinct from old.status
       or new.type is distinct from old.type
       or new.client_id is distinct from old.client_id
       or new.transfer_date is distinct from old.transfer_date
       or new.pallets_received is distinct from old.pallets_received
       or new.cases_received is distinct from old.cases_received
       or new.received_by is distinct from old.received_by
       or new.receipt_condition is distinct from old.receipt_condition
       or new.exceptions is distinct from old.exceptions then
      raise exception 'Transfer % is %; only the signed document and notes can change.',
        old.transfer_number, old.status;
    end if;
    return new;
  end if;
  select count(*) into v_lines from public.wh_transfer_lines where transfer_id = new.id;
  if (new.type is distinct from old.type or new.client_id is distinct from old.client_id) then
    if old.status <> 'draft' or v_lines > 0 then
      raise exception 'Type and client can only change on a draft with no pallets.';
    end if;
  end if;
  if new.status is distinct from old.status then
    if not (
         (old.status = 'draft'     and new.status in ('scheduled','completed','cancelled'))
      or (old.status = 'scheduled' and new.status in ('draft','completed','cancelled'))
    ) then
      raise exception 'A transfer cannot go from % to %.', old.status, new.status;
    end if;
    if new.status in ('scheduled','completed') then
      if v_lines = 0 then
        raise exception 'Transfer % has no pallets.', new.transfer_number;
      end if;
      if new.status = 'scheduled' and new.scheduled_at is null then
        raise exception 'Set the date and time first.';
      end if;
      perform public.wh_check_lines_ready(new.id, new.type);
    end if;
    if new.status = 'completed' then
      if new.received_by is null or btrim(new.received_by) = '' then
        raise exception 'Record who moved the pallets.';
      end if;
      if new.pallets_received is null or new.cases_received is null then
        raise exception 'Record the pallets and cases moved.';
      end if;
      if new.receipt_condition is null then
        raise exception 'Record the condition: good, or exceptions noted.';
      end if;
      if new.receipt_condition = 'exceptions' and coalesce(btrim(new.exceptions), '') = '' then
        raise exception 'Describe the exceptions.';
      end if;
      new.completed_at := now();
    end if;
  end if;
  return new;
end;
$function$;

create or replace function public.wh_guard_line_insert()
returns trigger language plpgsql set search_path to 'public', 'pg_temp' as $function$
declare
  t record;
  p record;
begin
  select * into t from public.wh_transfers where id = new.transfer_id for update;
  if not found then
    raise exception 'Transfer not found.';
  end if;
  if t.status <> 'draft' then
    raise exception 'Pallets can only be added while transfer % is a draft.', t.transfer_number;
  end if;

  select pa.*, s.client_id as sku_client, s.inventory_type, l.qa_status, l.lot_number
    into p
    from public.wh_pallets pa
    join public.wh_skus s on s.id = pa.sku_id
    left join public.wh_lots l on l.id = pa.lot_id
   where pa.id = new.pallet_id
   for update of pa;
  if not found then
    raise exception 'Pallet not found.';
  end if;

  if p.current_transfer_id is not null and p.current_transfer_id <> t.id then
    raise exception 'Pallet % is already on another open transfer.', p.pallet_tag;
  end if;
  -- IS DISTINCT FROM, not <>: client_id is NULL for Good Liquid's own stock,
  -- and <> against NULL would let any pallet onto any transfer.
  if p.sku_client is distinct from t.client_id then
    raise exception 'Pallet % belongs to a different owner than this transfer.', p.pallet_tag;
  end if;
  if p.status in ('shipped','void') then
    raise exception 'Pallet % is %.', p.pallet_tag, p.status;
  end if;

  if t.type in ('to_conri_finished','to_conri_overflow','to_conri_packaging') and p.location <> 'good_liquid' then
    raise exception 'Pallet % is already in storage or gone.', p.pallet_tag;
  end if;
  if t.type in ('pull_back','outbound_pickup') and p.location <> 'conri' then
    raise exception 'Pallet % is not in storage.', p.pallet_tag;
  end if;
  if t.type = 'to_conri_finished' then
    if p.inventory_type <> 'finished_good' then
      raise exception 'Pallet % is not a finished good; use an empty cans or packaging transfer.', p.pallet_tag;
    end if;
    if p.lot_number is null then
      raise exception 'Pallet % has no lot. Finished goods need a QA-released lot.', p.pallet_tag;
    end if;
    if p.qa_status <> 'released' then
      raise exception 'Lot % is on QA hold. Release it before it goes into storage.', p.lot_number;
    end if;
  end if;
  if t.type = 'to_conri_overflow' and p.inventory_type <> 'empty_can' then
    raise exception 'Pallet % is not empty cans; use a finished-goods or packaging transfer.', p.pallet_tag;
  end if;
  if t.type = 'to_conri_packaging' and p.inventory_type <> 'packaging' then
    raise exception 'Pallet % is not packaging.', p.pallet_tag;
  end if;

  if new.line_no is null then
    select coalesce(max(line_no), 0) + 1 into new.line_no
      from public.wh_transfer_lines where transfer_id = new.transfer_id;
  end if;
  return new;
end;
$function$;

-- A move dated ahead but completed early counts from when it really happened,
-- the same rule billing uses.
create or replace function public.wh_after_transfer()
returns trigger language plpgsql set search_path to 'public', 'pg_temp' as $function$
begin
  if new.status = old.status then
    return null;
  end if;

  if new.status = 'completed' then
    update public.wh_pallets p
       set location = case new.type
                        when 'to_conri_finished'  then 'conri'
                        when 'to_conri_overflow'  then 'conri'
                        when 'to_conri_packaging' then 'conri'
                        when 'pull_back'          then 'good_liquid'
                        when 'outbound_pickup'    then 'shipped'
                      end,
           status   = case new.type
                        when 'to_conri_finished'  then 'stored'
                        when 'to_conri_overflow'  then 'stored'
                        when 'to_conri_packaging' then 'stored'
                        when 'pull_back'          then 'pulled'
                        when 'outbound_pickup'    then 'shipped'
                      end,
           received_at_conri = case when new.type in ('to_conri_finished','to_conri_overflow','to_conri_packaging')
                                    then least(coalesce(new.scheduled_at, now()), now()) else p.received_at_conri end,
           current_transfer_id = null
     where p.id in (select pallet_id from public.wh_transfer_lines where transfer_id = new.id);
  elsif new.status = 'cancelled' then
    update public.wh_pallets
       set current_transfer_id = null
     where current_transfer_id = new.id;
  end if;
  return null;
end;
$function$;

-- Saved notes: same facts, without the old warehouse's name. Who received the
-- old loads (wh_transfers.received_by) is a locked custody record and stays.
update public.wh_pallets
   set notes = regexp_replace(notes, 'CONRI receipt 3032503 lists 9612.*?Ask Paul to correct it\.', 'This is the 24 ct Sleek tray.')
 where notes ~ 'Ask Paul';
update public.wh_transfers
   set notes = 'Recorded 10/18: Mike pulled two pallets of 12 ct Slim trays about 10/10 and used them in production.',
       released_by = null
 where transfer_number = 'GL-TR-20261010-01';
update public.wh_skus set notes = replace(notes, 'SKU given to CONRI on transfer', 'SKU listed on transfer') where notes ~ 'CONRI';
update public.wh_pallets   set notes = replace(replace(replace(notes, 'to CONRI', 'to storage'), 'at CONRI', 'in storage'), 'from CONRI', 'from storage') where notes ~ 'CONRI';
update public.wh_transfers set notes = replace(replace(replace(notes, 'to CONRI', 'to storage'), 'at CONRI', 'in storage'), 'from CONRI', 'from storage') where notes ~ 'CONRI';
update public.wh_lots      set notes = replace(replace(replace(notes, 'to CONRI', 'to storage'), 'at CONRI', 'in storage'), 'from CONRI', 'from storage') where notes ~ 'CONRI';
