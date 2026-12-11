# inventory

## ingredients.js — Ingredient receiving and container tracking

Sidebar: **Operations → 🫙 Ingredients** (admin and sales). Schema:
`supabase/migrations/20261211120000_ingredient_tracking.sql`. Test:
`tests/ingredients.test.cjs`.

Verify once at receiving, then scan to find, check and use. Every physical
box, bag, pail or bottle gets its own record and its own QR label, even when
several hold the same ingredient.

### Floor workflow

1. **Receive and inspect.** Open the delivery and compare it with the packing
   slip: identity, quantity, condition, supplier lot, expiration.
2. **+ Receive delivery.** Owner (a client, or **Good Liquid shared stock**),
   job, ingredient, supplier, lot, dates, contents, quantity and unit,
   location, the three inspection checks (Pass / Fail / Not checked), the
   documents this container must have before release, and photos of the
   supplier label, packing slip and COA. **Identical containers** = N creates N records.
   Optionally pick the job line it fills (only lines of the same ingredient are
   offered): it is reserved for that line, up to what the line still needs.
3. **Print and apply the label.** Saving opens the labels (4 x 2 in, or
   2.25 x 1.25 in) with the QR, container ID, ingredient, client/job and the
   quantity received. Keep the supplier label visible.
4. **Assign a location.** From the 📍 Locations list.
5. **Update by scanning.** The QR is a link to `/?ing=GL-000142`. Any phone
   camera opens it; the CRM keeps the code through sign-in and opens the
   record. Android Chrome can also use **📷 Scan** in the page. Actions: Move,
   Opened, Use (for a job reservation or from free stock), Count (reason
   required), Receiving checks, Release, Hold, Reject, Discard, Reserve for
   job, Print label, Attach document, Edit details.

### Statuses

Container: **Received — awaiting release** (`hold`, always the starting
state) → **Available** (released) → **Depleted** (nothing left), or
**Rejected** / **Discarded** (final; open reservations on it are closed).

Job line (Job dashboard): **Needed** and **Ordered** are stored on the line.
After stock is reserved the status is derived, never stored
(`lineStatus()`):

| Status | Rule |
|---|---|
| Partially received | reserved < required |
| Received — hold | reserved covers it, but used + released stock does not |
| Available | used + released reserved stock ≥ required |
| Depleted | everything reserved has been used or written off |

Quantities convert within a dimension (kg/g/lb/oz, L/mL/gal, each), never
across.

### Rules the database enforces

- Staff have **no update grant** on a container's quantity, status, location
  or opened time. Those change only by inserting an `ing_events` row; the
  `ing_guard_event` trigger validates it and `ing_apply_event` applies it.
  So every move or withdrawal is recorded, by construction.
- `ing_events` is append-only (no update, delete or truncate; the owner too).
- New containers always start on hold with the server's code, quantity and
  receiver; the page cannot set them.
- Open reservations on a container never exceed what is left in it, so shared
  stock is never counted twice. Reserved stock can only be used against its
  reservation; unreserved use is limited to the free amount.
- A client's material can only be reserved for that client's jobs, and a
  container's job must belong to its owner (composite foreign key).
- A container can only be reserved for a job line of the **same ingredient**:
  equal `ingredient_key`, a stored generated column computed by
  `ing_ingredient_key()` (Unicode NFKC, whitespace collapsed, trimmed, lower
  case). The page mirrors it as `ingKey()` to filter choices only. A
  container or job line with reservations cannot be renamed to another key,
  and a job line with reservations cannot change client, job or unit
  dimension.
- Release requires `identity_ok`, `packing_slip_ok` and `condition_ok` all
  **true** (NULL = not checked, false = failed; both refuse) and an attached
  document of every kind in the container's `docs_required`. Those fields
  change only on hold; every change is an `inspect` event in the history.
  A required document cannot be deleted from a released container.
- Only released stock can be used. Reject needs a container on hold.
  Reject, discard and count need a reason.
- Owner, unit, received quantity and receipt are permanent.

Proof: `scripts/ingredient-tracking-proof.sql` asserts these as staff,
warehouse and a self-registered stranger inside a transaction it rolls back.

### Access

Staff only at the database (`is_gl_staff()` plus the restrictive tenant
guard). Portal customers, self-registered users and anon read nothing. The
warehouse role is refused `ing_requirements` and `ing_allocations` ("gl
warehouse guard"): job ingredient quantities are formula-shaped, and formulas
are blocked from that role. It can read containers, events, locations and
documents. The triggers count reservations through the SECURITY DEFINER
helpers `ing_open_reserved()` and `ing_is_reserved()`, so reserved stock stays
protected for a caller who cannot read the reservations. The page is
offered to admin and sales only (`page.ingredients` on Users & Permissions).

### Files and storage

Label photos, packing slips and COAs are in the private `ingredient-docs`
bucket under `containers/<container id>/`, opened through 5-minute signed
URLs. The QR library is `qrcode-generator@1.4.4` from jsDelivr, loaded on
first print with a pinned SRI hash. The label stylesheet is
`gl-print-ing-label.css`.

### Not built yet

- Splitting one container into several (e.g. portioning a 25 kg bag into
  labelled tubs). Today: count the parent down and receive the portions.
- An outer-box label listing several containers of a mixed box. Today: each
  container is received and labelled on its own.
- Customers seeing their own materials in the portal. That would be a new,
  separately reviewed policy scoped to `current_customer_client_id()`.
