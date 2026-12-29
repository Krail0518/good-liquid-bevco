-- Prorating is now a rule for every client (PRORATE_FROM in warehouse.js and
-- wh-billing.mjs), so the one-client-one-month table added earlier the same
-- day is not needed. Applied after the page and wh-monthly-billing stopped
-- reading it.
--
-- ROLLBACK: re-run 20261229030000_warehouse_prorated_months.sql.
drop table if exists public.wh_billing_prorations;
