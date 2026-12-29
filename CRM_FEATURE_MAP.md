# Good Liquid Bev Co — CRM Feature Map

> **Purpose:** Source of truth for every page, button, system, and admin gate in the CRM.
> Before making ANY UI change, read the relevant section(s) here first.
> Last audited: 2026-06-28.
> Sections 1, 4, 8 and 12 updated 2026-09-23 for partial payments (GL-126) and
> the injector guard (GL-127). The rest has not been re-audited since the date
> above, so treat it as that old.

---

## HOW TO USE THIS DOCUMENT

- **Adding a button?** Find the page in Section 1. Check Section 6 (admin gates) and Section 4 (invoice detail) if relevant.
- **Touching navigation?** Read Section 2 (top bar) and Section 3 (sidebar) in full before changing anything.
- **Adding a new IIFE or JS system?** Read Section 5 and Section 9 to understand what global state already exists.
- **Touching an edge function?** Read Section 7 first.
- **Not sure if something is admin-only?** Section 6 has the complete list.
- **Touching anything that counts money owed?** Read Section 12 first. The rule
  that "unpaid" is not the same as `status === 'pending'` has already cost this
  codebase one round of silently wrong totals.

---

## 1. CRM PAGES — COMPLETE INVENTORY

### Main Pages (All Roles)

| Page ID | Sidebar ID | Title | Role | Header Buttons |
|---------|-----------|-------|------|----------------|
| `cpg-dashboard` | (no id; always visible) | DASHBOARD | All | `+ New Invoice` (primary) |
| `cpg-clients` | `nav-clients` | CLIENTS | Admin/Sales | (none in header). The **ONBOARDING** section (module `crm-onboarding.js` → `glClientOnboardingSection`) renders in BOTH client surfaces — the admin/sales edit form (`glOpenEditClient` in `crm-edit-client.js`, top of form; this is what a card click opens for non-viewers) and the read-only detail popup (via `glClientInfoSections` in `crm-client-detail.js`). The edit form also mounts the **📎 DOCUMENTS card** (`glRenderDealDocs` from `crm-deal-docs.js`, container `#gl-ec-docs`) — NDA / Process Authority letter / formulas / labels carried over from the pipeline at convert, plus staff and portal-customer uploads. Each client-scoped row carries a **👁 Visible to client / 🔒 Internal** toggle (`.gl-dd-vis`) that flips `deal_documents.client_visible`; staff uploads default internal (migration 20260914090400), customer uploads are set visible, publishing a `Formula`-type document asks for a second confirmation, and every flip is recorded by the `gl_audit_document_visibility` trigger. Two doc types feed the entitlement-gated portal tabs: **`Product Render`** and **`Market Analysis`** publish into the portal's Renders and Market Analytics tabs through the same `client_visible` toggle as everything else — there is deliberately no second visibility mechanism (GL-077 was exactly that mistake). The same modal's **📋 PRODUCTION QUOTES** panel (`quote-builder.js` → `injectClientQuotesPanel`, container `#gl-cq-list`) gives each quote a **⚙ Services** control (`.gl-q-svc`) opening an inline editor: a project picker (unarchived only), the three portal services, and the quote status. Moving a quote to **`accepted`** with services ticked fires `trg_quote_grant_entitlements`, which writes `grant` rows into `project_entitlement_events` and emails the client — it is idempotent, refuses to grant without a signed-in actor, and grants nothing when no project is set. Portal side: the customer dashboard has an **🔒 AGREEMENTS & CONTRACTS** section (crm-portal-customer.js) listing the client's `deal_documents` with download (signed URL, client-docs bucket) and a customer upload control (RLS: "deal_documents customer read" + "deal_documents customer upload", migration 20260807000000): live status (Invited / Opened / Submitted) + `📨 Send / resend onboarding email` (`glSendOnboardingLink`) + `🔗 Copy link` (`glCopyOnboardingLink`). Reuses the pipeline-convert email + `gl_onboarding_create` RPC. The `🔑 Invite Customer Login` picker auto-fills the email from the picked client and explains that logins attach to a client; brand-new people go Clients/pipeline-convert → onboarding email. |
| `cpg-pipeline` | `nav-pipeline` | PIPELINE | Admin/Sales | Header: `📋 Quote Builder` and `🗂 Quotes` (both admin). **🗂 Quotes** (`glOpenQuotesList`, `src/modules/quotes/quote-builder.js`) lists every saved quote — including ones linked to no client or deal — with Sent/Draft/Accepted/Declined filters (opens on Sent), search, PDF, and links to the client or deal. Each row has a **status dropdown** (Draft/Sent/Declined; Accepted is shown locked and is only set from the client panel, because it unlocks portal services) and a **🧾 Invoice** button: a linked quote opens the invoice builder directly; an unlinked one first asks which client (likely matches first, or "+ Add as a new client" which opens Add Client prefilled and links the quote once it is saved), links the quote, then opens the invoice. Emailing a quote from the builder stamps `sent_at`/`sent_to` and promotes a draft to Sent. The deal panel's edit mode mounts the **🧪 FORMULATION block** (`glFormulationBlock` from `crm-formulation.js`, container `#ddp-formulation`, field prefix `ddp-form`) — a done checkbox, a formulator dropdown fed by the `formulators` table, and what the brand spent. Saved by `saveDealDetail()` into `deals.formulation_done` / `_vendor` / `_spend`; the read-only view mode shows it back via `glFormulationSummary`. The same block appears in the client editor (prefix `gl-ec-form`) and in the read-only client popup. The dashboard's **🧪 FORMULATION REVENUE** card (`glRenderFormulationDash`, container `#dash-formulation`, registered via `GL_HOOKS.registerDashPatch`) totals the cut across clients and open leads, broken out per house. It de-duplicates by company name/email: converting a lead creates a client but never sets `deals.client_id`, so the same brand can carry formulation on both rows — the lead is skipped and the skip count shown. |
| `cpg-tracker` | `nav-tracker` | PROJECT TRACKER | Admin/Sales | One row per live project (and per open lead), drawn as a 14-step line in four phases: Sales (Lead in · Qualified · Quote sent · Won), Onboarding, Formulation (Formulation · 1 L batch rounds · 1 L batch approved · 50 L batch · Process Authority letter), Production (Scheduled · Production run · Quality check and shipped · Invoiced and paid). Module `src/modules/pipeline/project-tracker.js`, container `#trk-body`. **Sales steps are derived** from `deals` / `quotes` / `product_intake` and are never stored as milestones (milestones are client-readable). Every other step is a `project_milestones` row: clicking a dot opens an inline editor (status select + Save, write checked with `.select()`) with the step's history from `audit_log`. Filters: phase, Waiting on client, Stalled (current step > 14 days, on-hold projects excluded); Prospecting leads untouched for 90+ days are hidden behind a toggle. A won deal whose client has no project offers **+ Create project**. Steps also **move by themselves** (migration 20261115150000): finishing a step starts the next; onboarding submitted → Onboarding; Process Authority letter uploaded → that step; production run at Production → Scheduled, at Ship → Production run; invoice paid after shipping → Invoiced and paid. Finishing Formula revisions starts the next 1 L round; 1 L batch approved closes the loop. Auto moves are forward-only and audited with `details.auto_source`. The portal shows the same milestones (skipped ones hidden). **Layout:** an **overview strip** at the top counts clients on each step (yellow dot waiting on client, red triangle stalled; click a segment to filter, `step:<key>`), and a **☰ List / ▦ Board / ⎯ Timeline** toggle (remembered per device in localStorage key `gl-tracker-view`). List: cards grouped by phase (Production first), per-phase colours, a NOW callout, step X of Y. Board: a column per step plus Complete, clients as cards (12 per column, then a link). Timeline: one bar per phase from step dates (`phaseSpans`), the live phase striped to today, `projects.target_date` as a marker; actual history only, no forecast. Clicking a board card or timeline name opens that client in the list with its current step's editor. Help section `help-tracker` opens with the narrated video `tutorials/tutorial-tracker.mp4` (storyboard `tracker` in `tools/tutorial-videos/gen-video.cjs`, invented brands). |
| `cpg-invoices` | `nav-invoices` | INVOICES | Admin/Sales | `+ New Invoice` (primary). Filter pills: All / Draft / Pending / Paid / Overdue / **Partial**, each matching `invoices.status` exactly. Row actions: `Paid` (`quickPaid`), **`💵 Part`** (`glRecordPayment` — opens the payment form for a part payment; hidden on paid, voided and draft), `↩ Unpaid/Pending` (`quickUnpaid`), 📱 SMS on overdue, 👁 view, 🗑 delete. A part-paid row shows a `partial payment` badge and the balance under the amount — see §12. |
| `cpg-newinv` | (no sidebar item; nav via button) | CREATE INVOICE | Admin/Sales | (form only) |
| `cpg-referrals` | `nav-referrals` | REFERRALS | Admin/Sales | `+ Log referral` (primary) |
| `cpg-referrers` | `nav-referrers` | REFERRERS | Admin/Sales | `+ Add referrer` (primary) |
| `cpg-activity` | `nav-activity` | ACTIVITY FEED | All | (filter pills only) |

### Operations Pages

| Page ID | Sidebar ID | Title | Role | Header Buttons |
|---------|-----------|-------|------|----------------|
| `cpg-production-runs` | `nav-production-runs` | PRODUCTION RUNS | Admin/Sales | `+ Add Run` (primary) |
| `cpg-samples` | `nav-samples` | SAMPLE SHIPMENTS | Admin/Sales | `+ Log Shipment` (primary) |
| `cpg-warehouse` | `nav-warehouse` | WAREHOUSE STORAGE | Admin/Sales (hidden until an admin or sales login reveals it in `auth.js` `loginUser`; `'warehouse'` is in the sales page list in `permissions-service.js`; the `warehouse` and `viewer` roles are refused; per-user checkbox `page.warehouse` on Users & Permissions) | `+ New transfer` (primary). Tabs: Dashboard / Transfers / SKU master / Outbound orders / BOL pallet sheets / Billing. Module `src/modules/warehouse/warehouse.js`; controls use a module-private `data-wh` allowlist, not `data-gl-action`. See `src/modules/warehouse/README.md`. |
| `cpg-ingredients` | `nav-ingredients` | INGREDIENTS | Admin/Sales (hidden until an admin or sales login reveals it in `auth.js` `loginUser`; `'ingredients'` is in both sales page lists in `permissions-service.js`; the `warehouse` and `viewer` roles are refused; per-user checkbox `page.ingredients`) | `📷 Scan`, `+ Receive delivery` (primary). Tabs: Containers / Job dashboard / Locations. Module `src/modules/inventory/ingredients.js`; controls use a module-private `data-ing` allowlist. One record and one QR label (`GL-000142`, linking to `/?ing=GL-000142`) per physical container. Container quantity, status and location change ONLY by inserting an `ing_events` row (no update grant on those columns); reservations (`ing_allocations`) can never exceed what is left in a container. See `src/modules/inventory/README.md`. |
| `cpg-formulas` | `nav-formulas` | FORMULA VAULT | Admin/Sales | `+ New Formula` (primary) |
| `cpg-yield` | `nav-yield` | YIELD TRACKER | Admin/Sales | `+ Log Completion` (primary) |
| `cpg-content` | `nav-content` | CONTENT CALENDAR | Admin/Sales | `+ New Post` (primary) |
| `cpg-defects` | `nav-defects` | DEFECTS / NCRs | Admin/Sales | `+ Log Defect` (primary) |
| `cpg-vendors` | `nav-vendors` | VENDORS | Admin/Sales | `+ Add Vendor` (primary) |

### Calendars

| Page ID | Sidebar ID | Title | Role | Header Buttons |
|---------|-----------|-------|------|----------------|
| `cpg-calendar` | `nav-calendar` | GENERAL CALENDAR | Admin/Sales | `+ Add Event` (primary) |
| `cpg-production-cal` | `nav-production-cal` | PRODUCTION SCHEDULE | Admin/Sales | `🤖 AI Optimize`, `+ Add Production Run` (primary) |

### Compliance & Quality

| Page ID | Sidebar ID | Title | Role | Header Buttons |
|---------|-----------|-------|------|----------------|
| `cpg-compliance` | `nav-compliance` | COMPLIANCE | Admin/Sales | (none) |

**Compliance tabs:** Today's Tasks · Open Logs · Forms Library (compliance.js) · History · Weekly Review · Trace Lot · 🔬 ATP Swabs (injected by `ensureExtraTabs()` in compliance.js).
The ATP Swabs tab and its customer report live in `src/modules/production/atp-swabs.js` (form `GMP-ATP-001`, stored in `compliance_records`).
Hygiena EnSURE test types (facility instrument: EnSURE V.2): ATP (UltraSnap, SuperSnap, AquaSnap Total, AquaSnap Free), MicroSnap (Total, EB, Coliform, E. coli; incubation recorded), enzyme (ZymoSnap ALP, CrossCheck). Units per limit rule (RLU, CFU, mU/L). Equipment comes from the CIP equipment list (`cip_equipment`).
A daily "ATP swabs — pre-op" task is generated on production days. Signing from Open Logs runs `glAtpPrepareSign()` (same rules as the form).
**One job = one record.** A job's rows (tanks, can, fill heads) live in ONE `compliance_records` row. Drafts may hold blank readings; "✎ Continue" reopens the same row (checked update, `status='draft'` only). Test plans (`app_settings.atp_plans`) pre-fill a job's rows and auto-load by client name. A job can link to a production run, or straight to a client (`client_id`, exact match only) when there is no run. Rows may carry their own `tested_on` date. With no limit rule, the operator records the instrument's own PASS/CAUTION/FAIL (`limits.instrument = true`). The DB trigger `gl_guard_compliance_signature` forbids backdated or altered signatures.
Help: `help-atp` section in `src/shared/help.js`; video `tutorials/tutorial-atp.mp4` from storyboard `atp` in `tools/tutorial-videos/gen-video.cjs`.
The report is a downloaded PDF (jsPDF) that is **sent to a client**: `selectForClient()` must only ever include that client's runs. See the file header and `tests/atp-swab-report.test.cjs`.
ATP RLU limits have NO defaults: they are rules by test type [+ equipment] [+ location], set in the tab's ⚙️ ATP limits and stored in `app_settings.atp_limits`. A test with no matching rule cannot be signed.
| `cpg-cip` | `nav-cip` | CIP / SANITATION LOG | Admin/Sales | `+ Log Cycle` (primary) |

**CIP / Sanitation Log toolbar** (in `#cip-body`, cip-audit.js): tank search · `🖨️ Print / PDF` (`#gl-cip-print`, prints the cycles on screen). The cycle detail has `⬇️ Download PDF` (`#gl-cipd-pdf`, saves a .pdf file via `window.glDownloadCipPdf()` and jsPDF from `ensureJsPdf`) and `🖨️ Print` (`#gl-cipd-print`). The print buttons call `window.glPrintComplianceLog()` in `src/modules/production/compliance-print.js` (stylesheet `gl-print-log.css`). The Daily GMP register viewer (`glOpenGMPRegister`, gmp.js) has the same `🖨️ Print / PDF` (`#gl-gmp-reg-print`); on Calibration (`GMP-CAL-001`) an Instrument filter (`#gl-gmp-reg-inst`) narrows both the list and the printout. Test: `tests/compliance-print.test.cjs`.

| `cpg-holds` | `nav-holds` | HOLD TAGS | Admin/Sales | `+ New Hold Tag` (primary) |
| `cpg-audit` | `nav-audit` | AUDIT LOG | **Admin only** (hidden) | Filter input |

### Tools & Admin

| Page ID | Sidebar ID | Title | Role | Header Buttons |
|---------|-----------|-------|------|----------------|
| `cpg-tasks` | `nav-tasks` | TASKS | Admin/Sales | `+ Add Task` (primary) |
| `cpg-documents` | `nav-documents` | DOCUMENTS | Admin/Sales | `+ Upload Document` (primary) |
| `cpg-inventory` | `nav-inventory` | INVENTORY | Admin/Sales | `+ Add Item` (primary) |
| `cpg-announcements` | `nav-announcements` | ANNOUNCEMENTS | Admin/Sales | `+ Post` (primary) |
| `cpg-customers` | `nav-customers` | CUSTOMER LOGINS | **Admin only** (hidden) | `📧 Send Onboarding Email` (primary) |
| `cpg-users` | (no sidebar item — accessed via top bar `#top-btn-users`) | USERS & PERMISSIONS | **Admin only** | `+ Invite user` (primary); Backup button injected by fix.js into `.cph` |

### Special Pages (Open via function, not sidebar nav)

- **Time Tracker** — `nav-time-tracker` → `openTimeTracker()`
- **Reports** — `nav-reports` → `openReports()` (teal highlight)
- **AI Settings** — `nav-ai-settings` → `openAISettings()` (teal highlight)

---

## 2. TOP BAR — COMPLETE ELEMENT INVENTORY

**Container:** `#crm-top` (52px height, dark theme)

### Left
- **Brand logo + name** (`.crm-brand`) — "Good Liquid" + "CRM" badge; not clickable

### Center
- Empty spacer

### Right (`.crm-top-actions`)
1. **💬 Chat** (`#crm-chat-btn`) — toggles CRM chat sidebar; all users
2. **🔔 Bell** (`#notif-bell`) — opens `#notif-panel`; badge `#notif-badge` shows unread count; all users

### User Section (`.crm-usr`)
3. **Avatar + Name** (`.crm-av`, `.crm-user-name`) — initials, name, role badge (gold=Admin, blue=Sales)
4. **🔑 Users & permissions** (`#top-btn-users`) — **ADMIN ONLY** — `cNav('users',null)`; shown by login check
5. **💾 Backup all data** (`#top-btn-backup`) — **ADMIN ONLY** — `window.glExportEverything()`; shown by same login check
6. **📨 Send digest** (`#top-btn-digest`) — **ADMIN ONLY** — `runDailyDigestNow()`; shown by same login check
6. **🔑 Password** — `openChangePwModal()`; all users
7. **Sign out** — `logoutCRM()`; all users

**Critical:** Items 4–6 have `display:none` in HTML. They are revealed by the admin login check in **fix.js line 281** (`window.loginUser`), NOT by the `data-gl-perm` permission scanner and NOT by the version of loginUser in index.html (that version is overridden by fix.js and never runs). If you add more admin-only top bar buttons, follow the same pattern: give them an `id`, set `display:none` in HTML, and add the reveal inside the `if(u.role==='admin')` block at **fix.js line 281**.

---

## 3. SIDEBAR NAVIGATION — COMPLETE INVENTORY

**Container:** `#crm-sidebar` (192px width)

Items hidden by default (admin-only) use `style="display:none"` and are shown by the `if(u.role==='admin')` block in index.html at login.

| Section | Label | ID | onclick | Admin-only |
|---------|-------|-----|---------|------------|
| **MAIN** | 📊 Dashboard | (none) | `cNav('dashboard',this)` | No |
| | 👥 Clients | (none) | `cNav('clients',this)` | No |
| | 📋 Pipeline | (none) | `cNav('pipeline',this)` | No |
| | 🧭 Project Tracker | `nav-tracker` | `cNav('tracker',this)` | No (admin + sales; page `tracker` in PERMISSIONS) |
| **BILLING** | 🧾 Invoices | (none) | `cNav('invoices',this)` | No |
| | ➕ New Invoice | (none) | `cNav('newinv',this)` | No |
| **REFERRALS** | 🤝 Referrals | `nav-referrals` | `cNav('referrals',this)` | No |
| | 👤 Referrers | `nav-referrers` | `cNav('referrers',this)` | No |
| **OTHER** | 📡 Activity | `nav-activity` | `cNav('activity',this)` | No |
| **OPERATIONS** | 🏭 Production Runs | `nav-production-runs` | `cNav('production-runs',this)` | No |
| | 📦 Sample Shipments | `nav-samples` | `cNav('samples',this)` | No |
| | 🏬 Warehouse Storage | `nav-warehouse` | `cNav('warehouse',this)` | Admin + Sales (hidden until login) |
| | 🫙 Ingredients | `nav-ingredients` | `cNav('ingredients',this)` | Admin + Sales (hidden until login) |
| **CALENDARS** | 📅 General Calendar | `nav-calendar` | `cNav('calendar',this)` | No |
| | 🏭 Production Schedule | `nav-production-cal` | `cNav('production-cal',this)` | No |
| **OPERATIONS PRO** | 🧪 Formula Vault | `nav-formulas` | `cNav('formulas',this)` | No |
| | 📈 Yield Tracker | `nav-yield` | `cNav('yield',this)` | No |
| **MARKETING** | 🗓️ Content Calendar | `nav-content` | `cNav('content',this)` | No |
| **COMPLIANCE** | 📋 Compliance Tasks | `nav-compliance` | `cNav('compliance',this)` | No |
| | 🧼 CIP / Sanitation Log | `nav-cip` | `cNav('cip',this)` | No |
| | 🚫 Hold Tags | `nav-holds` | `cNav('holds',this)` | No |
| | 📜 Audit Log | `nav-audit` | `cNav('audit',this)` | **YES** (hidden) |
| **QUALITY & SUPPLY** | ⚠️ Defects / NCRs | `nav-defects` | `cNav('defects',this)` | No |
| | 🏭 Vendors | `nav-vendors` | `cNav('vendors',this)` | No |
| **TOOLS** | ✅ Tasks | `nav-tasks` | `cNav('tasks',this)` | No |
| | 📁 Documents | `nav-documents` | `cNav('documents',this)` | No |
| | 📦 Inventory | `nav-inventory` | `cNav('inventory',this)` | No |
| | 📣 Announcements | `nav-announcements` | `cNav('announcements',this)` | No |
| | ⏱️ Time Tracker | `nav-time-tracker` | `openTimeTracker()` | No |
| | 🌐 Customer Logins | `nav-customers` | `cNav('customers',this)` | **YES** (hidden) |
| | 📊 Reports | `nav-reports` | `openReports()` | No (teal) |
| | 🤖 AI Settings | `nav-ai-settings` | `openAISettings()` | No (teal) |

**Note:** There is NO `nav-users` sidebar item. The Users & Permissions page is accessed exclusively via the `#top-btn-users` button in the top bar (admin only). Do NOT add a sidebar nav item for it — the user wants it in the top bar only.

---

## 4. INVOICE DETAIL TOOLBAR — COMPLETE BUTTON INVENTORY

**Container:** `#inv-detail` overlay

### Native HTML Buttons (always present, in order)

| # | Text | Class | onclick | Notes |
|---|------|-------|---------|-------|
| 1 | ← Back | `.cbtn` | `closeDetail()` | Returns to invoice list |
| 2 | ✓ Mark paid | `.cbtn.grn` | `markStatus('paid')` | Green |
| 3 | ⚠ Mark overdue | `.cbtn.amber` | `markStatus('overdue')` | Amber |
| 4 | ✉ AI Follow-Up | `.cbtn` | `openFollowUpModal()` | Opens email composer |
| 5 | 📧 Send Invoice | `.cbtn` | `openSendInvoiceModal(currentInvId)` | Email modal with PDF attach |
| 6 | ✏️ Edit | `.cbtn` | `window.openEditInvoice(currentInvId)` | Re-opens invoice builder |
| 7 | ⬇ PDF | `.cbtn` | `downloadInvoicePDF(currentInvId)` | Browser print dialog |
| 8 | 🤖 AI Email | `.cbtn` | `aiDraftEmail(...)` | Generates professional email |

### Conditionally Injected Buttons (fix.js IIFEs)

| Button | CSS class | Condition | Action | Admin-only |
|--------|-----------|-----------|--------|------------|
| Void | `.gl-void-btn` | Status = pending | Marks invoice void | Yes |
| Record Payment | `.gl-pay-btn` | Invoice open | Opens payment entry modal | Yes |
| Collect | `.gl-collect-btn` | Stripe enabled | Opens Stripe Checkout | Yes |
| Delete | (two-step IIFE) | Admin | Removes invoice; 2-step confirm | Yes |
| Push to QB | (QBO IIFE) | QBO connected | Sends to QuickBooks Online | Yes |
| Request Signature | (Dropbox Sign IIFE) | Dropbox Sign enabled | Sends signature request | No |
| ✍️ Customer sign-off | `.gl-signoff-btn` | Saved invoice (`supaId`), admin login | `glOpenInvoiceSignoff(currentInvId)` (`src/modules/customers/agreements.js`) — customer e-signs the Invoice Acceptance and Product Responsibility terms, plus the Contract Manufacturing Agreement if they have none signed, in one packet. Also injects a `.gl-signoff-status` line at the top of `#inv-detail-content` (not sent / sent / signed / declined). | Yes |

**Important:** Injected buttons use DOM-presence class guards. Before injecting, each function checks `btnRow.querySelector('.gl-xxx-btn')`. If the class is already in the DOM, injection is skipped — this prevents duplicates regardless of MutationObserver timing.

**And the other half of that rule (GL-127).** Each injector also sets a
`detail.dataset.xxxInjected` flag so it runs once per opening. That flag must be
set **only after the button has actually been appended**, never at the top of
the function. Four of them set it first, which meant a run that arrived before
`window.currentInvId` or the action row existed — the observer fires 300ms after
*any* mutation, so this happens often on a slow render — marked the panel done
and never tried again. Record Payment, Void, Collect and the builder's PO field
simply never appeared, until you closed and reopened the invoice. The class
guard above stops duplicates; the flag is an optimisation, and an optimisation
that skips work must only fire once the work is done.

---

## 5. GLOBAL SYSTEMS (fix.js IIFEs) — KEY INVENTORY

### Authentication & Session
- Login/logout, session state, `window.currentUser`, `window.loginUser(u)`, `window.glSignOut()`
- On admin login: shows `nav-audit`, `nav-customers`, `#top-btn-users`, `#top-btn-digest`

### Permission System
- `window.glCan(permId)` — check component permission
- `window.can(page)` — check page access
- Admins bypass all checks automatically
- `data-gl-perm` attribute gates element visibility
- Scans DOM via `scanAndHide()` — only reliable at page-load, NOT for elements added after login

### Invoice Management (Core)
- `window.INV` — current invoice being edited
- `window.invoices` — all invoices (live cache)
- `window.saveInvoice(status)`, `window.deleteInvoice(id, opts)`
- Two-step delete IIFE uses `replaceChild` to avoid event listener conflicts

### Audit Logging
- `window.glAudit(action, target, details)` — logs to `audit_log` table
- All admin destructive actions must call this before executing

### PDF Generation
- `ensureJsPdf()` — lazy-loads jsPDF from CDN on first call
- `window.downloadInvoicePDF(id)` — browser print dialog
- `generateInvoicePdf()` — native-text PDF (~10-20KB)

### Data Export (Admin)
- `window.glExportEverything()` — full DB dump via JSZip
- JSZip is pre-warmed at IIFE init time (not on click) to avoid first-click delay
- No `confirm()` dialog — starts immediately with a progress overlay

### Daily Digest
- `runDailyDigestNow()` — manually triggers `daily-digest` edge function
- Auto-runs via cron at 7am UTC

### MutationObserver Watchers
- Multiple IIFEs observe `.crm-panel` for DOM changes
- Trigger `setTimeout(runInjectors, 300)` on any mutation
- Guards with dataset flags AND DOM-presence class checks (`.gl-void-btn`, `.gl-pay-btn`, `.gl-collect-btn`)
- **Risk:** If you change `.crm-panel` structure, these observers may fire unexpectedly

---

## 6. ADMIN-ONLY FEATURES — COMPLETE LIST

### How Admin Gating Works

Three mechanisms, used in combination:

1. **HTML `display:none` + login check** — element starts hidden; `if(u.role==='admin')` block in **fix.js line 281** (the active `loginUser`) shows it at login. The version of this check in index.html is dead code — fix.js overrides `window.loginUser` entirely.
2. **`data-gl-perm` attribute** — `scanAndHide()` in permission system reveals/hides at page load. Has timing issues — do not rely on it for elements that must be visible immediately after login.
3. **Inline JS role check** — function body checks `currentUser.role !== 'admin'` before executing.

**For new admin-only elements:** Use mechanism 1. Give the element an `id`, set `display:none` in HTML, add the reveal to fix.js line 281 inside the `if(u.role==='admin')` block.

### How Per-User Permission Gating Works (non-admin users)

1. On login, `loginUser()` shows the CRM panel and starts polling for `perms.loaded`
2. Concurrently, `onAuthStateChange('SIGNED_IN')` fires `loadPermissions()` — fetches `permission_components` and `user_permissions` tables from Supabase (3–4 DB calls, ~300–800ms)
3. When `perms.loaded` becomes true, the polling loop in `loginUser` calls `applyGating()` immediately
4. `applyGating()` hides nav items the user can't access, then checks if the current active page is forbidden — if so, redirects to the first permitted page
5. `cNavGuard` wraps `window.cNav` to block direct navigation to forbidden pages
6. Per-checkbox changes call `glTogglePerm()` → upserts to `user_permissions` table → takes effect next login for that user

**Key constraint:** Permission changes take effect on the target user's NEXT login, not immediately. The `perms.userPerms` cache is loaded once at login.

**`glCan(componentId)` logic:** checks `user_permissions` row for this user → falls back to `permission_components.default_on` → if component doesn't exist in table, returns `true` (fail-open).

**Preset Apply button:** uses `window.glPresets` (same object as `ROLE_PRESETS`) — if this is undefined, the dropdown is empty and Apply does nothing. Both are set together at declaration: `var ROLE_PRESETS = window.glPresets = {...}`.

### Admin-Only Navigation

| Element | Mechanism | Reveals |
|---------|-----------|---------|
| `nav-audit` sidebar item | Login check | Audit Log page |
| `nav-customers` sidebar item | Login check | Customer Logins page |
| `#top-btn-users` top bar button | Login check | Users & Permissions page |
| `#top-btn-digest` top bar button | Login check | Manual digest trigger |

### Admin-Only Pages

- **Audit Log** (`cpg-audit`) — last 200 recorded actions, searchable
- **Customer Logins** (`cpg-customers`) — portal access management, onboarding emails
- **Users & Permissions** (`cpg-users`) — invite, remove, role change, per-user permission toggles; Backup all data button

### Admin-Only Invoice Actions (Injected)

- Delete Invoice (two-step confirm)
- Void Invoice
- Record Payment
- Collect (Stripe Checkout)

### Admin-Only Functions (inline role check)

| Function | Permission ID | What it does |
|----------|--------------|--------------|
| `glExportEverything()` | `action.export.bulk` | Full data export (ZIP) |
| `glExportInvoicesCsv()` | `action.export.csv` | Invoice CSV export |
| `markStatus('paid')` | `action.invoice.mark_paid` | Mark invoice paid |
| `deleteClient()` | `action.client.delete` | Remove a client |
| `deleteDeal()` | `action.deal.delete` | Remove a deal |
| `deleteInvoice()` | `action.invoice.delete` | Remove an invoice |
| `removeUser()` | (super-user only) | Delete user + purge auth record |
| `glTogglePerm()` | (admin only) | Toggle per-user permission |
| `glOpenAgreements({clientId|dealId})` | (admins, plus staff with **Send NDAs and agreements** (`action.agreements.send`, off by default) ticked in Users & Permissions; DB: `can_send_agreements()` RLS, migration 20261206150000; `agreement-sign` checks the same) | **📄 Agreements** generator — Mutual NDA / Contract Manufacturing Agreement, auto-filled from the deal/client; Download PDF, Save to Documents, Send for e-signature (built in: edge function `agreement-sign` emails a private link to the public page `/sign.html`; client signs, then Good Liquid; signed PDF + certificate filed to Documents automatically; per-signer progress + Resend link under "On file"). Table `agreement_signers` (migration 20261007140000). Module `src/modules/customers/agreements.js`. Buttons: Pipeline deal panel (view mode, saved deals, `glAgreementsFromDeal`), Clients list row (`glAgreementsForClient`), Edit Client modal footer (`#gl-ec-agreements`). Tables `agreement_templates`, `agreements` (migration 20261007120000). **Invoice sign-off** (migration 20261117180000): a third kind, `invoice_acceptance` (template editable in Agreement Templates; client signature only, no countersign; `agreements.invoice_id` links the invoice). From the invoice detail's **✍️ Customer sign-off** (`glOpenInvoiceSignoff`): pick the kill step (pasteurization accepted / declined / n.a. — printed on the acceptance), and the Contract Manufacturing Agreement is included automatically when the client has none signed (older unsigned copies are voided). Both go out with `agreement-sign {action:'send_packet'}` — shared `agreements.packet_id`, ONE email, ONE page on `/sign.html`, one consent + typed name; each document keeps its own SHA-256 and signed PDF + certificate in Documents (client-visible). Every invoice PDF (print + emailed) carries the short-form terms, `window.GL_INVOICE_TERMS_NOTE` in crm-index-core.js. |
| `glOpenAgreementTemplates()` | (admin only) | Edit the agreement template wording. 🤖 AI Tools → Settings & Integrations → Agreement Templates. |
| `glOpenSalesDecks()` | (admin only; DB: restrictive admin-only writes on `sales_decks` and the `sales-decks` bucket) | **📑 Sales Decks** — 🤖 AI Tools → Settings & Integrations → Sales Decks. Lists `sales_decks` (label, file, size, upload date), **⬆ Upload / Replace PDF** per deck (PDF only, 15 MB max, stored at `sales-decks/<key>/<filename>`), and an **Auto-send to new quote requests** toggle (one deck at a time — unique index; a deck labelled confidential needs an inline second step). The auto-send deck is emailed by the `quote-decks` edge function to every new website quote request, once per prospect (`deals.deck_sent_at`, `email_log` template `sales_deck`). `lotus_nutra_pricing` is another client's confidential pricing: never auto-send it (the sender refuses it anyway). Module `src/modules/pipeline/sales-decks.js`; migration 20261012050000. |

---

## 7. EDGE FUNCTIONS — COMPLETE CATALOG

**Base URL:** `https://ufjkeqmxwuyhbqyugcgg.supabase.co/functions/v1/<name>`

**Deploy script:** `supabase/deploy-functions.sh` — run `bash supabase/deploy-functions.sh` after any function change

| Function | Purpose | Caller | Required Secrets | Notes |
|----------|---------|--------|-----------------|-------|
| `invite-staff-user` | Sends invite email; retries if email "already registered" by purging stale auth record | `openInviteModal()` → fetch | Auto-provided by Supabase | Smart re-invite logic for previously removed users |
| `delete-staff-user` | Hard-deletes auth.users record + profiles row | `removeUser()` → fetch | Auto-provided by Supabase | Requires caller to be super-user |
| `stripe-checkout-session` | Generates Stripe Checkout URL | `openStripeCheckout()` | `STRIPE_SECRET_KEY` | Test mode uses `sk_test_` key |
| `send-sms` | Sends SMS via Twilio | `sendSMS()` | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | |
| `dropbox-sign` | Sends e-signature request | `requestSignature()` | `HELLOSIGN_API_KEY`, `HELLOSIGN_TEST_MODE` | |
| `qbo-connect` | Returns QuickBooks OAuth URL | `openQBOAuth()` | `INTUIT_CLIENT_ID`, `INTUIT_CLIENT_SECRET`, `INTUIT_REDIRECT_URI`, `INTUIT_ENV` | |
| `qbo-callback` | Stores QBO OAuth tokens (no-verify-jwt) | Intuit redirect | Same as above | Stores in `qbo_tokens` table |
| `qbo-disconnect` | Revokes QBO token | `disconnectQBO()` | Same as above | Clears `qbo_tokens` |
| `qbo-push-invoice` | Pushes invoice to QuickBooks | `pushToQBO()` | Same + stored tokens | |
| `daily-digest` | Sends daily summary email | Cron (7am UTC) + `runDailyDigestNow()` | Mailgun secrets | Sends to all opted-in users |
| `mailgun-send` | Wrapper for Mailgun API | Other functions | `MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAILGUN_FROM_EMAIL` | |
| `mailgun-webhook` | Receives Mailgun bounces/opens (no-verify-jwt) | Mailgun → Supabase | None | Updates `contacts` table |
| `quote-decks` | Emails the auto-send sales deck (PDF) to a new website quote request, once per prospect; alerts Mike (`deck_send_failed`) on any failure | `gl_dispatch_quote_decks` via pg_net, from `submit_quote_request` | Vault `gl_notify_secret` (body secret); Gmail via `gmail-send` | verify_jwt=true (anon bearer); max 30 sends/hour, fails closed |

---

## 8. SUPABASE TABLES

**Project ref:** `ufjkeqmxwuyhbqyugcgg`

### Core Tables

| Table | Key Fields | Notes |
|-------|-----------|-------|
| `profiles` | id, email, role, name, initials, color, tc, status, is_super_user, notify_daily_digest | Role: admin/sales/viewer |
| `clients` | id, name, email, phone, contact_name, notes, rate_overrides (JSONB), formulation_done, formulation_vendor, formulation_spend, formulation_pct | Formulation fields written by `crm-formulation.js`; revenue = spend x pct / 100, derived on read |
| `formulators` | id, name (unique), active, sort_order | The formulation houses the 🧪 dropdown offers. Staff-only RLS; add new ones from the dropdown, no migration needed |
| `invoices` | id, invoice_number (GL-XXXX), client_id, amount, paid_amount, status, line_items (JSONB), stripe_payment_link, qbo_id | status: draft/pending/paid/overdue/voided/**partial**. `paid_amount` is maintained by the `gl_derive_invoice_paid_state` trigger — never written by hand |
| `invoice_payments` | invoice_number, amount, method, paid_at, reference, provider, provider_event_id, event_kind | The money ledger, append-only: `invoice_payments_immutable` blocks UPDATE and DELETE. `event_kind`: payment/reversal/legacy_backfill; a reversal carries a negative amount |
| `referrals` | id, referrer_id, client_name, deal_value, commission_rate, commission_amount, status | status: lead/presented/won/paid/lost |
| `referrers` | id, name, email, phone, default_rate | |
| `activity_feed` | id, user_id, action_type, target, details (JSONB), timestamp | action_type: call/email/deal/invoice/note/ref |
| `audit_log` | id, action, target, details (JSONB), user_id, timestamp | Admin-only view |
| `qbo_tokens` | id=1, access_token, refresh_token, realm_id, expires_at | Single row; never sent to client |
| `permissions` | user_id, permission_id, enabled | Per-user permission overrides |

### Operations Tables

`production_runs` · `sample_shipments` · `formulas` · `yield_logs` · `calendar_events` · `content_calendar` · `cip_logs` · `compliance_tasks` · `compliance_records` · `hold_tags` · `defects` · `vendors` · `inventory` · `ing_locations` · `ing_containers` · `ing_requirements` · `ing_allocations` · `ing_events` · `ing_documents` · `tasks` · `documents` · `announcements` · `time_entries` · `notifications` · `contacts` · `email_templates` · `app_settings`

### Compliance / Regulatory Tables

`inspector_tokens` · `facilities` · `client_allergen_declarations` (see migration `20260518000003_phase4_sql_pack.sql`)

---

## 9. KEY GLOBAL VARIABLES & WINDOW FUNCTIONS

### State Variables

| Variable | Type | Purpose |
|----------|------|---------|
| `window.currentUser` | Object | Logged-in user: `{id, email, role, name, is_super_user}` |
| `window.users` | Array | All team members |
| `window.clients` | Array | All clients (cached) |
| `window.invoices` | Array | All invoices (live cache — single source of truth) |
| `window.supa` | Supabase Client | Authenticated DB connection |
| `window.INV` | Object | Invoice being edited; cleared on save |
| `window.currentInvId` | String | Invoice currently open in detail view |
| `window.GL_APP_SETTINGS` | Object | Feature flags from `app_settings` table |

### Core Functions

| Function | What it does |
|----------|-------------|
| `cNav(page, el)` | Navigate to page; update `.act` class on sidebar item |
| `loginUser(u)` | Set current user; show admin elements; load all data |
| `glSignOut()` | Clear session; return to login |
| `glAudit(action, target, details)` | Log action to `audit_log` table |
| `glCan(permId)` | Returns boolean; check component permission for current user |
| `can(page)` | Returns boolean; check page access for current user |
| `glIsSuperUser()` | Returns boolean; true only for Mike |
| `toast(msg, type)` | Show ephemeral toast notification |
| `saveInvoice(status)` | Persist `window.INV` to Supabase + update `window.invoices` array |
| `deleteInvoice(id, opts)` | Remove from Supabase + `window.invoices`; logs audit |
| `glExportEverything()` | Export all tables as ZIP; no confirm dialog — starts immediately |
| `runDailyDigestNow()` | Call `daily-digest` edge function manually |
| `removeUser(id)` | Call `delete-staff-user` edge function; hard-deletes auth record |
| `openInviteModal()` | Open user invite form |

---

## 10. CHANGE SAFETY CHECKLIST

Before making any change, confirm:

- [ ] I have read the relevant section(s) of this document
- [ ] I know exactly which HTML element(s) I am adding/removing/modifying
- [ ] I know whether the element is admin-only and how it is gated
- [ ] If touching navigation: I have confirmed where the page is accessed from (sidebar vs. top bar) and am not moving it
- [ ] If adding a new button: I know what page it lives on and whether it injects into the DOM or is native HTML
- [ ] If touching a IIFE: I have checked for MutationObserver side effects
- [ ] If touching an edge function: I have updated `deploy-functions.sh` if needed and know which secrets are required
- [ ] I will describe what I am about to change and get confirmation before writing code if the intent is ambiguous

---

## 11. KNOWN ARCHITECTURAL CONSTRAINTS

1. **No `nav-users` in sidebar.** Users & Permissions is accessed via `#top-btn-users` in the top bar. Do not add it to the sidebar.
2. **`data-gl-perm` is unreliable for login-time visibility.** The permission scanner runs asynchronously and may not fire before the user sees the top bar. Use the explicit `if(u.role==='admin')` login check instead for anything that must appear immediately.
3. **`window.invoices` is the single source of truth.** Never reset or reassign it from a non-invoice context.
4. **JSZip must be pre-warmed.** `ensureJsZip()` is called at IIFE init time. Do not move it inside a click handler.
5. **Two-step delete uses `replaceChild`.** The original delete button is preserved as `_armed.orig` for restore. Do not replace the entire toolbar when the two-step state is armed.
6. **Chrome suppresses `confirm()`.** Never use `confirm()` for gating a user action. Use a custom two-step UI pattern instead (see the delete IIFE for reference).
7. **Re-inviting a removed user.** `invite-staff-user` edge function automatically purges the stale `auth.users` record if the profile shows `status = 'inactive'`. No manual SQL cleanup needed.
8. **Drag-drop kanban.** The HTML structure for the production runs kanban exists but JS drag logic is not yet implemented. Don't break the column structure.

---

## 12. PARTIAL PAYMENTS & THE MONEY LEDGER (GL-126)

**`invoice_payments` is the source of truth for money received.** `invoices.status`
and `invoices.paid_amount` are *derived* from it by the
`gl_derive_invoice_paid_state` trigger. Never set a paid state by hand — an
UPDATE that disagrees with the ledger is a bug, not a shortcut.

### Statuses

`draft` · `pending` · `overdue` · `paid` · `voided` · `partial`

`partial` means some money has arrived and some is still owed. It is derived,
never chosen: `paid` wins when the balance is settled, `draft` and `voided` are
preserved (a payment must not resurrect a voided invoice), and `partial`
otherwise takes precedence — including over a stored `overdue`. Overdue-ness is
not lost, because `effectiveInvoiceStatus()` recomputes it from the due date and
A/R aging buckets by due date rather than by status.

### Recording and undoing

| Action | Where | Calls |
|--------|-------|-------|
| Record a part payment | `💵 Part` on the invoice row, or `Record Payment` in the detail toolbar | `gl_record_manual_payment` — refuses more than the balance |
| Undo one payment | `Undo` beside a payment in the history | `gl_reverse_one_payment` |
| Undo everything | `↩ Unpaid` on the row | `gl_reverse_invoice_payments` |

The ledger is **append-only and enforced** — `invoice_payments_immutable` blocks
UPDATE and DELETE. An undo appends a compensating negative row, so the mistake
and its correction both stay on the record with who and why. Reversing a
reversal, reversing twice, and reversing a Stripe payment are all refused; Stripe
money must be refunded in Stripe or the two ledgers disagree.

### The trap to avoid when adding a status

Do **not** write `status === 'pending' || status === 'overdue'` to mean "still
owed", and do not sum `invoice.amount` to mean "still owing". Thirteen call
sites did both, which meant that adding `partial` would have dropped part-paid
invoices out of A/R aging, cash-flow, credit limits, the dashboard and the
customer portal — where the client would also have lost the button to pay the
rest — while the ones that remained overstated the debt by whatever had already
been paid. Use:

```js
window.glIsInvoiceOutstanding(inv)  // any status that still owes money
window.glInvoiceBalance(inv)        // what is left; never the total, never negative
```

Both live in `crm-index-core.js`. The portal has its own copies (`invIsOpen`,
`invBalance`) because it reads rows straight from the table rather than from
`window.invoices` — and its queries must select `paid_amount`, or the balance
silently renders as the full amount.
