# UniBio Purchase — Test Report

**Date:** 2026-12-12 · **Suite:** `tests/run-tests.js` (jsdom + in-memory fake Supabase) · **Run:** `npm test`

## Method

The real `UniBio Purchase - with Stock.html` and `login.html` are loaded into jsdom and driven through their actual functions/DOM. The Supabase backend is faked in-process (`makeFakeServer`) mirroring `supabase-schema.sql`: `signInWithPassword`, `getSession`, `app_profiles` lookup, and the `initialize_shared_state` / `save_shared_state` RPCs **including optimistic version checking**. Page instances can share one fake server, which is how the original multi-system bug is regression-tested. The real `supabase-client.js` glue (profile helpers, client wiring) is loaded unmodified.

## Results

| Run | Passed | Failed |
| --- | --- | --- |
| First run (before fixes) | 25 / 31 | 6 (5 app bugs + 1 test bug) |
| After fixes | **31 / 31** | 0 |

Covered (31 cases): boot/logged-out state; Supabase login happy path, wrong password, unknown email, missing profile; profile display-name/role fallbacks; degraded mode without Supabase; PO math (subtotal/GST/total); PO create + validations (supplier, qty, GST range, shipping site); PO edit revision flow; approvals & pending counts; PO delete/copy rules; **cross-system PO visibility**; **version-conflict blocking**; GRN submit/edit + stock sync + validations (acc>rec, rejection reason, locked month); duplicate-GRN guard; bill entry; stock weighted-average valuation, negative/low flags; stock IN/OUT entry rules; category auto-guess; product master add/duplicate/price; vendor add/approve/delete/edit; site dedupe; PO-list month default; `esc()`; `login.html` sign-in.

Not covered: Excel workbook import/export (needs the XLSX CDN), PDF/print rendering, live Supabase network/RLS enforcement, visual layout.

## Bugs found and fixed

| ID | Severity | Location | Bug | Fix |
| --- | --- | --- | --- | --- |
| B5 | Medium | `UniBio Purchase - with Stock.html:2238` `sendBill` | `grn: poGrn(p.id).id` threw `TypeError` for any PO without a GRN (UI normally hides this, but the function crashed). Reproduced by test. | Guard: toast "Record the GRN…" and return when no GRN exists. |
| B6 | Medium | `:2182` `sendGRN` | Create branch pushed a second `GRN-<po>` without checking; two GRNs (same id) could exist for one PO, double-counting stock. | Reject create when `poGrn(G.po)` exists; direct user to edit instead. |
| B7 | Low (UX) | `:2252` `initYM`, `sendPO` | PO list defaulted to the month of the **last created PO** instead of the current month — on a fresh login users could land on an old month and see an empty list ("POs not showing"). | Default to current month; `sendPO` now sets the filter to the saved PO's month so new/backdated POs stay visible. |
| B8 | Medium | `:2820` vendor Edit button, `:2835` `saveV` | Edit stored the vendor's **array index**; if the list changed (delete/insert) before saving, `Object.assign(S.vendors[e-1], V)` overwrote the **wrong vendor**. Reproduced end-to-end via DOM clicks. | Edit now carries the vendor **code**; save looks the vendor up by code. |
| B14 | Medium | `:2824` `delVendor` | Delete guard compared vendor names exactly; PO supplier `Priyanka Enterprises` vs vendor `Priyanka Enterprises - TN` bypassed it, allowing deletion of an in-use vendor. | Compare normalized names (case/whitespace-insensitive, trailing `- TN`-style suffix ignored). |
| B11 | Low | `:2232`, `:2262` | Button labelled "Export to Excel" only copied the bills table to the clipboard; no file was produced. | Relabelled "Copy bills to Excel". |

## Open issues / observations (not fixed — need a product decision)

| ID | Severity | Location | Issue |
| --- | --- | --- | --- |
| B12 | Medium | `:2736` `pmApplyWorkbook` | When the workbook has a Site column, importing **replaces** the entire product catalog for that site with only the workbook's rows — products absent from the workbook (e.g. added in the app) are silently dropped. Confirm intended sync semantics; consider merge-only mode. |
| O1 | Medium | `:1693`, `:1699`, `supabase-schema.sql:92` | On version conflict, saving is blocked until reload (`stateSaveBlocked`). Anything typed after the block exists only in memory and is **lost on reload**. Consider an in-app "refresh data" flow that preserves/confirms unsaved edits. |
| O2 | Low | `:1652` `removeSeedDemoTransactions` | Runs on every login and silently deletes PO `1633` (Sri Balaji Chemicals) / `1635` (Priyanka Enterprises) and their GRN/bill/stock rows if present in shared data. Safe for demo data, but would also delete a real PO if one ever matched. Recommend removing once legacy data is confirmed migrated. |
| O3 | Info | `save_shared_state` (`supabase-schema.sql:68`) | Every save re-uploads the **entire** state JSONB. Fine at current scale; will get slow/heavy as history grows. Consider per-entity tables long-term. |
| O4 | Low | `supabase-schema.sql:68` | RPC accepts any JSONB without server-side shape validation; a buggy/malicious client could corrupt shared state for everyone. Add server-side checks (required keys/types) if hardening is desired. |
| O5 | Info | `supabase-config.js` | Live project URL + publishable anon key are committed. This is by design for browser Supabase apps and RLS is enabled — acceptable, but never commit a `service_role` key. |
| O6 | Info | `save()` `:1681` | Offline/degraded mode: with no Supabase client, login is impossible and `save()` only toasts (no local persistence). Tested behavior; confirm this matches operational expectations. |
| O7 | Info | Site Management | The earlier JSON backup/restore feature was removed in the Supabase migration — shared state replaces it. Reintroduce only if offline export is needed. |

## Previously reported issues — now resolved by the Supabase migration

- **Original complaint (POs created on one system invisible on another):** root cause was browser `localStorage`-only storage. Architecture now uses shared Supabase state; regression test "multi-system sync" passes.
- **Hardcoded user list, `password123` backdoor, and "any username + 4-char password logs in" fallback** (former app/`login.html`): gone. Tests confirm wrong-password, unknown-email, and no-profile logins are all rejected.

## How to run

```shell
npm install   # once (installs jsdom)
npm test      # runs tests/run-tests.js, writes tests/results.json
```
