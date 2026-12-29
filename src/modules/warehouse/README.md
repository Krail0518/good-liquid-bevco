# warehouse — Warehouse Storage

Tracks every pallet at the **3PL warehouse**, our floor space behind the
Palmetto building. We make the pallet codes (`GL-P-000123`), print the
labels and move the pallets ourselves. Sidebar: **Operations → 🏬 Warehouse
Storage** (admin and sales). Code: `warehouse.js`. Schema:
`supabase/migrations/20260930120000_warehouse_storage.sql`, simplified by the
`warehouse_own_storage` migration (December 2026).

## Workflow

1. **SKU master.** Add each item once with its owner. Add lots and **QA
   release** them here.
2. **New transfer.** Type (to 3PL warehouse, back to production, ship out), client
   and date. It starts as a draft. **Quick build** creates pallets with their
   codes; **Pick existing pallets** adds ones already in the system.
3. **🖨️ Print paperwork**: packing list, then one label per pallet with a
   Code 128 barcode of its code.
4. **✓ Complete** once they are moved: counts, who, condition. This moves every
   pallet and writes the movement log. There is no scheduling step.
5. **Ship out**: pallets per item and pickup details. Picks earliest best by
   first and creates the pickup; **Mark shipped** with the BOL number.

A move dated in the past is stamped 8am that day, and billing counts from it.
A date in the future is only a plan: billing uses whichever came first, that
date or the moment it was completed.

## Monthly invoices (automatic)

At 9am Eastern on the 1st, the `wh-monthly-billing` edge function (pg_cron,
`20261115120000_wh_monthly_billing_cron.sql`) bills the month that just ended
with the same math as the Billing tab (`supabase/functions/_shared/wh-billing.mjs`,
pinned by `tests/wh-billing.test.mjs`): it creates each invoice, emails it with a
View & Pay link, marks the month billed and audits it. Mike gets one Telegram
summary. A client is skipped, and named in the summary, when the month is already
marked billed, a storage invoice for it exists, or the client has no email.

Staff can POST `{ "dryRun": true, "period": "YYYY-MM" }` to see what it would
send, or `{ "previewTo": "you@goodliquid.com" }` to receive the emails; neither
writes anything. An admin can POST `{ "period": "YYYY-MM" }` to run a month for
real. Months that are not over are refused.

## Prorating

Every client is prorated automatically: a pallet is charged for the days it was
there (arrival and leaving day included) over the days in the month, rounded to
the cent per pallet. `PRORATE_FROM` (2026-12, in both `warehouse.js` and
`wh-billing.mjs`) keeps earlier months, already billed as whole months, as they
were.

## Good Liquid's own packaging

Supplies we buy for ourselves have the owner **Good Liquid (own packaging)**:
`client_id IS NULL` on the SKU and the transfer, held exact by database checks.
Never billed. A Good Liquid pallet cannot ride a client's transfer, or the
other way round.

## Stored codes

The database still calls the storage area `conri` and the moves into it
`to_conri_*`, after the outside warehouse used until December 2026.
`wh_movements` is append-only and billing reads it, so the codes cannot be
renamed without rewriting history. Never show them: use `TYPES` and
`locLabel()`. `wh_pallets.conri_pallet_id`, `wh_transfers.conri_confirmation`
and `wh_skus.last_exported_at` are no longer read or written.

## Rules the database enforces (triggers, not just the page)

- Transfers go draft → completed (or cancelled). Completed and cancelled
  transfers are frozen, except for the signed document and notes.
- Finished goods need a QA-released lot to go into storage, checked when added
  and again at completion.
- A pallet is on at most one open transfer, and all pallets on a transfer
  belong to its client.
- Completing a transfer moves its pallets in the same statement.
- `wh_movements` is written only by trigger; nobody can edit or delete rows.
- Nothing is deletable except pallet lines on a draft. A pallet made in error is
  voided (only while it is in production and on no transfer).

## Access

Staff only at the database (`is_gl_staff()` plus the restrictive tenant guard).
Portal customers and self-registered users see zero rows; anon has no grant.
The page is open to **admin** and **sales** (`page.warehouse` on Users &
Permissions can take it from one sales user). The **warehouse** and **viewer**
roles are refused. Signed packing lists are in the private `warehouse-docs`
bucket and open through short-lived signed URLs.
