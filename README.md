# Kadoa-Inspired Mining Data Workbench

An independent, strictly local TypeScript prototype exploring three institutional data-reliability capabilities modeled around Kadoa's **Monitors / Triggers**, **Pipelines**, and **Datasets** workflows, unified on a single synthetic mining dataset (**Cordillera Copper Mine**, `MINE_CL_CORDILLERA`).

> **Independent prototype notice**: All filings, investor-relations pages, PDFs, extraction workers, and Snowflake/webhook destinations are synthetic and run strictly on `127.0.0.1` backed by local SQLite WAL storage. No live APIs, real issuers, external deliveries, or outbound network requests are used.

## Shared Synthetic Fixture (`fixtures/cordillera/`)

- **Canonical Asset**: `Cordillera Copper Mine` (`MINE_CL_CORDILLERA`, Antofagasta Region, Chile)
- **Two Issuers**:
  - **Andes Resources (`ANDR`)**: `60%` operator; reports `100%` consolidated contained copper (`kt`).
  - **Pacific Metals (`PMET`)**: `40%` JV partner; reports `40%` equity-share contained copper (`kt`).
- **Four Local HTML + PDF 1.4 Filings** (generated deterministically by `npm run generate:fixtures` with SHA-256 hashes in `fixtures/cordillera/manifest.json`):
  1. `ANDR_Q2_2026_v1`: Baseline 4-column table (`192.0 kt` contained, `171.0 kt` payable). Seeds the frozen golden snapshot and initial published job (`job_andr_q2_baseline_01`).
  2. `ANDR_Q3_2026_v1`: Layout-shifted 5-column table inserting `"Payable Cu (kt)"` (`178.0 kt`) ahead of `"Contained Cu (kt)"` (`200.0 kt`), plus a comparative `CY2026 Q2` row (`171.0 kt` payable, `192.0 kt` contained).
  3. `PMET_Q3_2026_v1`: Initial `40%` equity share = `74.0 kt` (`185.0 kt` implied 100% → `-7.5%` discrepancy vs. ANDR `200.0 kt`).
  4. `PMET_Q3_2026_v2`: Late amendment correcting `74.0 kt → 80.0 kt` (`200.0 kt` implied 100%), with `source_published_at = 2026-10-18T17:45:00Z` (before the Oct 18 UTC cutoff), `ingested_at = 2026-10-19T06:10:00Z`, and `first_available_at = 2026-10-19T06:15:00Z` (after the cutoff).

## Three Workflows

1. **Durable Workflow Triggers** — Isolates Kadoa's documented `skip-on-busy` trigger behavior from a SQLite WAL durable trigger outbox backed by an immutable filing byte archive and a separate OS child-process worker (`src/server/worker.ts`). Proves Filing #2 survives a real OS worker PID restart while queued, recovers after a pre-commit mid-claim worker stop via lease expiry, and commits strictly one extraction result per `(lane, filing_id, doc_revision, doc_hash)` even under replay or forced re-attempts.
2. **Repair Verification Gate (Pipelines)** — Runs three executable parser revisions (`rev1.ts`, `rev2.ts`, `rev3.ts`) against the real synthetic fixtures. Shows bad candidate `rev2` passing all four ordinary Data Quality checks (presence, uniqueness, numeric range, row completeness) while extracting `178.0 kt` from `"Payable Cu (kt)"` into `contained_cu_kt`. The Semantic Gate blocks promotion using source-column evidence and comparative Q2 anchor drift, keeps `job_andr_q2_baseline_01` (`192.0 kt`) pinned with zero `rev2` deliveries, and persists durable delivery intents (`publication_delivery_intents`) atomically with publication so mock Snowflake `503` outages remain visible and retryable across server restarts while deduplicating repeated retries on a stable `delivery_key`.
3. **Point-in-Time Dataset Reconciliation (Datasets)** — Preserves both raw issuer rows (`274.0 kt` → `280.0 kt` raw double-count), tracks `source_published_at`, `ingested_at`, and `first_available_at` as separate UTC timestamps, validates explicitly zoned ISO-8601 cutoffs (`Z` or `±HH:MM`, rejecting invalid/unzoned inputs with HTTP `400`), compares parsed instants inclusively on `first_available_at <= cutoff`, withholds canonical output when comparable 100%-basis values conflict (`200.0` vs. `185.0 kt`), canonicalizes cutoff timestamps for snapshot identity/hashes, and pins saved snapshots to their cutoff, result, evidence, and reconciliation rule version (`recon-v1.0.0`).

## Quick Start

Requires Node.js `>= 22.15` (uses Node's built-in `node:sqlite` WAL driver).

```bash
npm install
npm run build
DB_PATH=/tmp/kadoa-demo/workbench.db PORT=4310 npm start
```

Open `http://127.0.0.1:4310/#pipelines` for the recording, or use `#monitors` and `#datasets` to open the other views. Use **Reset demo** in the top bar (or `DB_PATH=... npm run reset`) to return cleanly to the opening Cordillera state.

## Verification Commands

```bash
npm run typecheck    # Client + server strict TypeScript checks
npm run build        # Regenerates synthetic HTML/PDF fixtures, builds Vite client & Node server
npm test             # Vitest integration suite (disposable temp SQLite DB + real worker restarts)
npm run test:e2e     # Playwright E2E across all 3 flows + 1440x900 & 390x844 layout checks
npm run screenshots  # Refreshes docs/screenshots/*.png from the production build
```

Playwright uses `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` when set, falls back to installed macOS Chrome (`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`), and otherwise uses Playwright-managed Chromium (`npx playwright install chromium`).

## Screenshots & Recording Runbook

- Runbook: [`docs/demo-recording-runbook.md`](docs/demo-recording-runbook.md)
- Screenshots:
  - [`docs/screenshots/01-durable-triggers.png`](docs/screenshots/01-durable-triggers.png)
  - [`docs/screenshots/02-repair-verification.png`](docs/screenshots/02-repair-verification.png)
  - [`docs/screenshots/02b-repair-published-rev3.png`](docs/screenshots/02b-repair-published-rev3.png)
  - [`docs/screenshots/03-pit-reconciliation.png`](docs/screenshots/03-pit-reconciliation.png)
