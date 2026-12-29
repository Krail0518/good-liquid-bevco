-- Owner's request, 2026-12-28: the receiver on the three October 2026 moves
-- into the old outside warehouse reads "Previous warehouse".
-- Completed transfers are frozen by wh_transfers_guard, so it is switched off
-- for this one statement and back on in the same transaction.
-- ROLLBACK: same steps, setting received_by back to 'Paul Nolletti (CONRI)'
-- on the same three transfers.
do $$
declare n int;
begin
  if not exists (select 1 from public.wh_transfers where received_by ~* 'conri') then
    return; -- a fresh database has no such rows
  end if;
  alter table public.wh_transfers disable trigger wh_transfers_guard;
  update public.wh_transfers set received_by = 'Previous warehouse'
   where received_by = 'Paul Nolletti (CONRI)'
     and transfer_number in ('GL-TR-20261008-01','GL-TR-20261020-01','GL-TR-20261020-02');
  get diagnostics n = row_count;
  alter table public.wh_transfers enable trigger wh_transfers_guard;
  if n <> 3 then
    raise exception 'Expected 3 transfers, changed %.', n;
  end if;
  insert into public.audit_log(action, target, actor_email, details)
  values ('wh_receiver_renamed', 'GL-TR-20261008-01, GL-TR-20261020-01, GL-TR-20261020-02', 'system:migration',
          jsonb_build_object('received_by', 'Previous warehouse', 'reason', 'Owner asked to remove the old warehouse contact name'));
end $$;
