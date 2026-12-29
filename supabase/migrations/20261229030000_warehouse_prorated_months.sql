-- Months a client's warehouse storage is billed by the day instead of the
-- whole month. One row = one client, one month. Read by the Billing tab and
-- by the wh-monthly-billing job. First use: Cure, December 2026 (owner's
-- request; their pallets arrived on four dates that month).
--
-- Staff can read it; changes go through a migration or the service role.
--
-- ROLLBACK: drop table public.wh_billing_prorations;
--   (redeploy the previous page and wh-monthly-billing first: both read it)
create table public.wh_billing_prorations (
  client_id  uuid not null references public.clients(id) on delete cascade,
  period     date not null check (extract(day from period) = 1),
  note       text,
  created_at timestamptz not null default now(),
  primary key (client_id, period)
);
alter table public.wh_billing_prorations enable row level security;
revoke all on public.wh_billing_prorations from anon, authenticated;
grant select on public.wh_billing_prorations to authenticated;
grant all on public.wh_billing_prorations to service_role;
create policy "wh_billing_prorations staff read" on public.wh_billing_prorations
  for select to authenticated using (public.is_gl_staff());
create policy "gl tenant guard" on public.wh_billing_prorations
  as restrictive for all to authenticated using (public.is_gl_staff()) with check (public.is_gl_staff());
create policy "gl warehouse guard" on public.wh_billing_prorations
  as restrictive for all to authenticated using (not public.gl_is_warehouse()) with check (not public.gl_is_warehouse());

insert into public.wh_billing_prorations (client_id, period, note)
select id, date '2026-12-01', 'First month: pallets arrived 12/07, 12/08, 12/15 and 12/23.'
  from public.clients where name = 'Cure';
