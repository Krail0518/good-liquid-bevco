-- Flash pasteurization is $0.05 per can for every can size (Dec 30, 2026)
--
-- Mike raised the 12 oz rate from $0.03 to $0.05. The 16 oz rate was already
-- $0.05 and is set again here so both can sizes match. Bottles
-- (bottling_pasteurization_per_btl) are not touched.
--
-- ROLLBACK:
--   update public.pricing_settings set value = 0.03, updated_at = now() where key = 'pasteurization_per_can';

update public.pricing_settings
   set value = 0.05, updated_at = now()
 where key in ('pasteurization_per_can', 'pasteurization_per_can_16');
