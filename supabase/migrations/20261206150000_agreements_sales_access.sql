-- ROLLBACK:
--   drop policy if exists "agreements permitted staff" on public.agreements;
--   drop policy if exists "agreement_signers permitted staff" on public.agreement_signers;
--   drop policy if exists "agreement_templates permitted staff read" on public.agreement_templates;
--   drop function if exists public.can_send_agreements();
--   delete from public.user_permissions where component_id = 'action.agreements.send';
--   delete from public.permission_components where id = 'action.agreements.send';
--
-- ════════════════════════════════════════════════════════════════
-- Agreements (NDAs, manufacturing agreements, invoice sign-offs) for
-- staff the owner chooses, not only admins.
--
-- Adds a "Send NDAs and agreements" checkbox to Users & Permissions
-- (component action.agreements.send, OFF by default). Admins keep full
-- access. A non-admin staff user gets access only when the box is ticked
-- for them. Template wording stays admin-only to edit; permitted staff
-- can read templates so drafts fill in.
--
-- Identities: admin unchanged; ticked staff read/write agreements and
-- signers; unticked staff, portal customers and self-registered
-- strangers get nothing (no profiles row means is_gl_staff() is false,
-- and the restrictive "gl tenant guard" policies still AND on top).
-- ════════════════════════════════════════════════════════════════

insert into public.permission_components (id, label, category, description, default_on, sort_order)
values ('action.agreements.send', 'Send NDAs and agreements', 'action',
        'Generate NDAs and manufacturing agreements and send them for e-signature', false, 312)
on conflict (id) do nothing;

create or replace function public.can_send_agreements()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists(
    select 1 from public.profiles p
    where p.id = auth.uid()
      and coalesce(p.status, 'active') <> 'inactive'
      and (
        p.role = 'admin'
        or coalesce(p.is_super_user, false)
        or coalesce(
             (select up.granted from public.user_permissions up
               where up.user_id = p.id and up.component_id = 'action.agreements.send'),
             (select pc.default_on from public.permission_components pc
               where pc.id = 'action.agreements.send'),
             false)
      )
  );
$$;
revoke all on function public.can_send_agreements() from public;
grant execute on function public.can_send_agreements() to authenticated;

drop policy if exists "agreements permitted staff" on public.agreements;
create policy "agreements permitted staff" on public.agreements
  for all to authenticated
  using (public.is_gl_staff() and public.can_send_agreements())
  with check (public.is_gl_staff() and public.can_send_agreements());

drop policy if exists "agreement_signers permitted staff" on public.agreement_signers;
create policy "agreement_signers permitted staff" on public.agreement_signers
  for all to authenticated
  using (public.is_gl_staff() and public.can_send_agreements())
  with check (public.is_gl_staff() and public.can_send_agreements());

drop policy if exists "agreement_templates permitted staff read" on public.agreement_templates;
create policy "agreement_templates permitted staff read" on public.agreement_templates
  for select to authenticated
  using (public.is_gl_staff() and public.can_send_agreements());

notify pgrst, 'reload schema';
