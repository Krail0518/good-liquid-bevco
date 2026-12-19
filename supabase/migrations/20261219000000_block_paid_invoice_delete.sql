-- ROLLBACK:
--   drop trigger if exists invoices_block_paid_delete on public.invoices;
--   drop function if exists public.gl_block_paid_invoice_delete();
--
-- A paid or part-paid invoice can never be deleted, by anyone.
--
-- This was already true indirectly: invoice_payments cascades from invoices
-- and is append-only, so a delete of any invoice with payment rows fails. But
-- that rests on every paid invoice having ledger rows. A trigger (rather than
-- an RLS policy) also binds the service role and edge functions, which bypass
-- RLS. Retire such an invoice with Void, which reverses the payments in the
-- ledger and keeps the history.
create or replace function public.gl_block_paid_invoice_delete()
returns trigger
language plpgsql
set search_path to 'public', 'extensions'
as $$
begin
  if old.status in ('paid', 'partial')
     or coalesce(old.paid_amount, 0) > 0
     or exists (select 1 from public.invoice_payments p where p.invoice_number = old.invoice_number) then
    raise exception 'invoice % has payments recorded and cannot be deleted; void it instead', old.invoice_number
      using errcode = '42501';
  end if;
  return old;
end
$$;

drop trigger if exists invoices_block_paid_delete on public.invoices;
create trigger invoices_block_paid_delete
  before delete on public.invoices
  for each row execute function public.gl_block_paid_invoice_delete();
