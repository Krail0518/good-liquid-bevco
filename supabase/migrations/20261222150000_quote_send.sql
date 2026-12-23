-- Send a saved quote from the CRM in the standard format (quote-send function).
--
-- ROLLBACK:
--   drop function if exists public.gl_send_quote(text, boolean, boolean, text[], text, text);
--
-- Defaults to a TEST send, which goes to the owner and records nothing. The
-- recipient is never a parameter: it is always the quote's own client_email.
-- service_role only; no browser role can execute it.
create or replace function public.gl_send_quote(
  p_quote_number text, p_test boolean default true, p_resend boolean default false,
  p_cc text[] default '{}', p_contact_name text default null, p_message text default null
) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_secret text; v_id bigint;
begin
  if not exists (select 1 from public.quotes where quote_number = p_quote_number) then
    raise exception '% is not saved in the CRM', p_quote_number;
  end if;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'gl_cron_secret' limit 1;
  if coalesce(v_secret, '') = '' then raise exception 'gl_cron_secret is missing from Vault'; end if;
  select net.http_post(
    url := 'https://ufjkeqmxwuyhbqyugcgg.supabase.co/functions/v1/quote-send',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret),
    body := jsonb_build_object('quote_number', p_quote_number, 'test', p_test, 'resend', p_resend,
      'cc', to_jsonb(p_cc), 'contact_name', p_contact_name, 'message', p_message),
    timeout_milliseconds := 60000) into v_id;
  return v_id;
end $$;
revoke all on function public.gl_send_quote(text, boolean, boolean, text[], text, text) from public, anon, authenticated;
grant execute on function public.gl_send_quote(text, boolean, boolean, text[], text, text) to service_role;
