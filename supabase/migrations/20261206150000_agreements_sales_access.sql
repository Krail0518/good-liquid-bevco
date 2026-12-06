-- ROLLBACK:
--   drop policy if exists "agreements sales all" on public.agreements;
--   drop policy if exists "agreement_signers sales all" on public.agreement_signers;
--   drop policy if exists "agreement_templates sales read" on public.agreement_templates;
--   drop function if exists public.is_agreements_user();
--
-- Let Sales logins generate and send agreements (NDAs, manufacturing
-- agreements, invoice sign-offs), not just admins. Template wording stays
-- admin-only to edit; Sales can read templates so drafts fill in.
-- The restrictive "gl tenant guard" policies on these tables still apply.

create or replace function public.is_agreements_user()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists(
    select 1 from public.profiles
    where id = auth.uid() and role in ('admin', 'sales') and coalesce(status, 'active') <> 'inactive'
  );
$$;
revoke all on function public.is_agreements_user() from public;
grant execute on function public.is_agreements_user() to authenticated;

drop policy if exists "agreements sales all" on public.agreements;
create policy "agreements sales all" on public.agreements
  for all to authenticated
  using (public.is_gl_staff() and public.is_agreements_user())
  with check (public.is_gl_staff() and public.is_agreements_user());

drop policy if exists "agreement_signers sales all" on public.agreement_signers;
create policy "agreement_signers sales all" on public.agreement_signers
  for all to authenticated
  using (public.is_gl_staff() and public.is_agreements_user())
  with check (public.is_gl_staff() and public.is_agreements_user());

drop policy if exists "agreement_templates sales read" on public.agreement_templates;
create policy "agreement_templates sales read" on public.agreement_templates
  for select to authenticated
  using (public.is_gl_staff() and public.is_agreements_user());
