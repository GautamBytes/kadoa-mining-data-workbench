# Demo Recording Runbook (75–90 Seconds)

**Framing**: Present this as an independent Kadoa-inspired local prototype built around one synthetic mining dataset (`MINE_CL_CORDILLERA`, Andes Resources 60% consolidated + Pacific Metals 40% equity share + 1 late amendment), using local loopback HTML/PDF fixtures, SQLite WAL, a real restartable Node worker process, and mock Snowflake delivery.

## 0. Portable Setup (Fresh Disposable Recording DB)

From the repository root:

```bash
npm install
npm run build
rm -rf /tmp/kadoa-recording
DB_PATH=/tmp/kadoa-recording/workbench.db PORT=4310 npm start
```

Open `http://127.0.0.1:4310` in Chromium at `1440 × 900`. Confirm the header shows `Independent prototype · synthetic filings & mock destinations` and a green `Worker wrk-... · PID ...` badge.

---

## Beat 1 — Durable Workflow Triggers (~30 s, Lead Demo)

1. Stay on **1 · Durable Triggers**.
2. Click **Run Baseline Burst**.
   - **Point out**: Under Kadoa's documented skip-on-busy behavior, `ANDR_Q3_2026_v1` extracts (`200.0 kt`), while `PMET_Q3_2026_v1` arrives mid-run and is marked `SKIPPED_TARGET_BUSY` (`1/2` extracted, `1` skipped).
3. Click **1. Publish Durable Burst** in the right-hand Durable Outbox card.
   - **Point out**: Baseline stays untouched (`1` skipped). Both filings' exact HTML/PDF bytes are archived with SHA-256 hashes; Filing #1 completes under Worker #1's PID while Filing #2 (`PMET_Q3_2026_v1`) stays persisted as `QUEUED`.
4. Note the active worker PID in the green badge, then click **2. Restart Worker & Drain**.
   - **Point out**: A new OS worker PID spawns, drains `PMET_Q3_2026_v1` from its verified archived bytes (`74.0 kt`), and reaches `2/2 committed · 0 dropped` across `2` distinct worker PIDs.
5. Click **3. Replay Filing #2** (and optionally **Run Mid-Claim Crash & Recovery Test**).
   - **Point out**: Replays deduplicate (`Replays deduplicated: 1`, committed results stay `2`). Mid-claim crash stops Worker A pre-commit (`0` rows), recovers under Worker B on attempt #2, and keeps `1` committed result even after a forced re-attempt.

---

## Beat 2 — Repair Verification Gate (~25 s, Pipelines)

1. Click tab **2 · Repair Verification**.
   - **Point out**: Last good dataset job is pinned to `job_andr_q2_baseline_01` (`rev1`, `192.0 kt`), `1` baseline delivery at mock Snowflake.
2. Click **1. Run rev1 (Baseline fails)** → shows `FAILED_EXTRACT` (`LAYOUT_DRIFT`) on the 5-column Q3 fixture.
3. Click **2. Run rev2 (Bad repair · 178 kt)**.
   - **Point out**: All four `[DQ]` checks (presence, uniqueness, numeric range, completeness) are **PASS**, yet `rev2` extracted `178.0 kt` from `"Payable Cu (kt)"` into `contained_cu_kt`. The Semantic Gate marks it **BLOCKED**, highlights `"Payable Cu (kt)"` (`Col 3`) in red on the source table, flags the comparative Q2 drift (`171.0 kt` vs. `192.0 kt`), leaves `job_andr_q2_baseline_01` published, and records **0** `rev2` deliveries.
4. Click **Try Publish rev2** → server returns `409 Conflict` (`Bad candidate (rev2) deliveries` remains `0`).
5. Click **3. Run rev3 (Corrected · 200 kt)** → green `"Contained Cu (kt)"` (`Col 4`), comparative Q2 `192.0 kt` (`+0.00%`), verdict **PASSED**.
6. Click **4. Publish & Deliver rev3**, then click **Retry Delivery rev3 (Dedup)**.
   - **Point out**: Published contained Cu advances to `200.0 kt` with `DELIVERED (rev3)` status and `1` clean new delivery (`2` total including baseline); retry deduplicates cleanly at the mock Snowflake destination (`rev3 dupes blocked: 1`).
   - *(Optional recovery beat)*: Toggle **Simulate Destination 503** before clicking **4. Publish & Deliver rev3** to see publication commit (`200.0 kt`) while delivery stays `FAILED_RETRYABLE (rev3)` in the amber pending-delivery banner across reloads/restarts; restore the destination and click **Retry Delivery (rev3)** to complete delivery once on the same stable `delivery_key`.

---

## Beat 3 — Point-in-Time Dataset Reconciliation (~25 s, Datasets)

1. Click tab **3 · Point-in-Time Reconciliation**.
   - **Point out**: Raw template union shows **`274.0 kt`** (double-counting Cordillera across ANDR 100% consolidated + PMET 40% equity). Both Latest and October Backtest withhold canonical output (`CONFLICT_WITHHELD`: `200.0 kt` vs. `185.0 kt` implied, `-7.5%`).
2. Click **1. Save October Snapshot (2026-10-18 UTC)**.
   - **Point out**: Pinned snapshot records `CONFLICT_WITHHELD`, `200.0 vs 185.0 kt`, `recon-v1.0.0`, and evidence `[ANDR_Q3_2026_v1, PMET_Q3_2026_v1]`.
3. Click **2. Make Late Amendment Available (PMET v2)**.
   - **Point out**:
     - **Latest Dataset View** resolves cleanly to **`RECONCILED · 200.0 kt`** (eliminating the `280.0 kt` raw double-count).
     - **Backtest · As Of Oct 18 UTC** and the **Pinned October Snapshot** BOTH stay **`CONFLICT_WITHHELD` (`200.0 vs 185.0 kt`)**, even though `PMET_Q3_2026_v2` carries an earlier `source_published_at` (`2026-10-18T17:45:00Z`), because it first became verified/available at `2026-10-19T06:15:00Z`!
4. Optional quick proof: switch **Active rule** to `recon-v1.1.0 (±10.0%)` and point out that the saved October snapshot remains strictly pinned to `recon-v1.0.0` and `CONFLICT_WITHHELD`.

---

## Reset Between Takes

Click **Reset Demo** in the top-right corner (or stop the server and delete `/tmp/kadoa-recording`). All three screens reset cleanly to opening state with a live worker process.
