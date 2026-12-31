-- The automatic deck email attached a PDF uploaded Nov 11, 2026, with prices
-- that have since changed. Point it at the deck served from the website, so the
-- emailed deck is always the current one. Needs the quote-decks function that
-- understands this address (deployed first). The old PDF stays in the bucket.
--
-- ROLLBACK:
--   update public.sales_decks
--      set storage_path = 'good_liquid_capabilities/Good Liquid Capabilities & Pricing 2026 (2).pdf',
--          size_bytes = 4963974, uploaded_at = '2026-11-11T14:44:16.842+00:00'
--    where key = 'good_liquid_capabilities';
update public.sales_decks
   set storage_path = 'https://www.goodliquidbevco.com/price-deck.pdf',
       size_bytes = 2503309,
       uploaded_at = now()
 where key = 'good_liquid_capabilities';
