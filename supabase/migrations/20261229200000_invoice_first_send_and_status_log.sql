-- ROLLBACK:
--   drop trigger if exists trg_audit_invoice_status on public.invoices;
--   drop function if exists public.gl_audit_invoice_status();
--   drop function if exists public.gl_invoice_prepare_first_send(text);
--   drop function if exists public.gl_invoice_mark_sent(text);
--   alter table public.invoices drop column if exists first_sent_at;
--   notify pgrst, 'reload schema';
--
-- WHAT WAS WRONG (GL-20261129, Dec 2026). The invoice was created on Dec 7
-- with that day as its due date and first emailed on Dec 28, so the client's
-- first copy already said OVERDUE. And nothing recorded who or what had set
-- that status.
--
-- 1. The first send starts the clock: due_date moves to the send day, keeping
--    the original gap between invoice date and due date, and an invoice that
--    was flagged overdue before anyone received it goes back to pending.
--    Resends never move the date. invoice_date is left alone.
-- 2. Every invoice status change is written to audit_log by a trigger, so the
--    nightly job, edge functions and hand edits are covered, not only buttons.

alter table public.invoices add column if not exists first_sent_at timestamptz;

-- Invoices already emailed must not have their due date moved by a resend.
update public.invoices i
   set first_sent_at = s.at
  from (
    select num, min(at) as at from (
      select target as num, created_at as at from public.audit_log where action = 'invoice_sent'
      union all
      select invoice_number, sent_at from public.email_log
       where invoice_number is not null and direction = 'outbound'
    ) x where num is not null and at is not null group by num
  ) s
 where s.num = i.invoice_number and i.first_sent_at is null;

create or replace function public.gl_invoice_prepare_first_send(p_invoice_number text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  inv public.invoices%rowtype;
  v_today date := (now() at time zone 'America/New_York')::date;
begin
  if not public.is_gl_staff() or public.gl_is_viewer() or public.gl_is_warehouse() then
    raise exception 'not allowed to send invoices' using errcode = '42501';
  end if;

  select * into inv from public.invoices where invoice_number = p_invoice_number for update;
  if not found then raise exception 'invoice % not found', p_invoice_number using errcode = 'P0002'; end if;

  if inv.first_sent_at is null and inv.status in ('draft', 'pending', 'overdue')
     and not coalesce(inv.is_credit_memo, false) then
    update public.invoices
       set due_date = v_today + greatest(coalesce(inv.due_date - inv.invoice_date, 0), 0),
           status   = case when inv.status = 'overdue' then 'pending' else inv.status end
     where id = inv.id
     returning * into inv;
  end if;

  return jsonb_build_object('due_date', inv.due_date, 'status', inv.status, 'first_sent_at', inv.first_sent_at);
end $$;

-- Called only after the email went out, so a failed send leaves the invoice
-- unsent and the next attempt sets the date again.
create or replace function public.gl_invoice_mark_sent(p_invoice_number text)
returns timestamptz
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare v_at timestamptz;
begin
  if not public.is_gl_staff() or public.gl_is_viewer() or public.gl_is_warehouse() then
    raise exception 'not allowed to send invoices' using errcode = '42501';
  end if;
  update public.invoices set first_sent_at = coalesce(first_sent_at, now())
   where invoice_number = p_invoice_number returning first_sent_at into v_at;
  if v_at is null then raise exception 'invoice % not found', p_invoice_number using errcode = 'P0002'; end if;
  return v_at;
end $$;

revoke all on function public.gl_invoice_prepare_first_send(text) from public, anon;
revoke all on function public.gl_invoice_mark_sent(text) from public, anon;
grant execute on function public.gl_invoice_prepare_first_send(text) to authenticated;
grant execute on function public.gl_invoice_mark_sent(text) to authenticated;

create or replace function public.gl_audit_invoice_status()
returns trigger
language plpgsql
security definer
set search_path to 'pg_catalog', 'pg_temp'
as $$
begin
  insert into public.audit_log (actor_id, actor_email, action, target, details)
  values (auth.uid(), public.gl_audit_actor_email(), 'invoice_status_changed', new.invoice_number,
          jsonb_build_object('source', case when auth.uid() is null then 'system' else 'user' end,
                             'from', old.status, 'to', new.status,
                             'due_date', new.due_date, 'amount', new.amount));
  return new;
end $$;

revoke all on function public.gl_audit_invoice_status() from public, anon, authenticated;

drop trigger if exists trg_audit_invoice_status on public.invoices;
create trigger trg_audit_invoice_status
  after update on public.invoices
  for each row when (old.status is distinct from new.status)
  execute function public.gl_audit_invoice_status();

notify pgrst, 'reload schema';
