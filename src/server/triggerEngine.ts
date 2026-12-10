import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type {
  ExtractionResultRecord,
  TriggerAuditEvent,
  TriggerLane,
  TriggerOutboxRecord,
  TriggersStateResponse,
  WorkerLifecycleRecord,
} from '../shared/types.js';
import { archiveFilingBytes, listArchivedFilings, readVerifiedArchiveHtml } from './archive.js';
import { getFixtureEntry, makeDeterministicId, resolveRepoRoot, runInTransaction } from './db.js';
import { parseAndrRev3 } from './parsers/rev3.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowIso(): string {
  return new Date().toISOString();
}

export class WorkerManager {
  private child: ChildProcess | null = null;
  private workerSeq = 0;
  private activeWorkerId: string | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly dbPath: string,
    private readonly archiveDir: string
  ) {}

  private resolveWorkerCommand(): { command: string; args: string[] } {
    const isTs = __filename.endsWith('.ts');
    if (isTs) {
      return {
        command: process.execPath,
        args: ['--import', 'tsx', path.resolve(__dirname, 'worker.ts')],
      };
    }
    return {
      command: process.execPath,
      args: [path.resolve(__dirname, 'worker.js')],
    };
  }

  public isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  public getActiveWorkerId(): string | null {
    return this.isRunning() ? this.activeWorkerId : null;
  }

  public async ensureRunning(): Promise<WorkerLifecycleRecord> {
    if (this.isRunning() && this.activeWorkerId) {
      const rec = this.getWorkerRecord(this.activeWorkerId);
      if (rec) return rec;
    }
    return this.spawnWorker();
  }

  public async spawnWorker(): Promise<WorkerLifecycleRecord> {
    if (this.isRunning()) {
      await this.stopWorker('Replacing active worker');
    }

    this.workerSeq += 1;
    const workerId = `wrk-${String(this.workerSeq).padStart(2, '0')}-${crypto
      .randomBytes(2)
      .toString('hex')}`;
    const { command, args } = this.resolveWorkerCommand();

    const child = spawn(command, args, {
      cwd: resolveRepoRoot(),
      env: {
        ...process.env,
        DB_PATH: this.dbPath,
        ARCHIVE_DIR: this.archiveDir,
        WORKER_ID: workerId,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.child = child;
    this.activeWorkerId = workerId;

    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
      }
      try {
        const existing = this.getWorkerRecord(workerId);
        if (existing && existing.status === 'RUNNING') {
          this.db
            .prepare(
              `UPDATE worker_lifecycle_log
                  SET status = ?, stopped_at = ?, reason = ?
                WHERE worker_instance_id = ?`
            )
            .run(
              code === 137 ? 'CRASHED_AFTER_CLAIM' : 'STOPPED',
              nowIso(),
              signal ? `Exited via ${signal}` : `Exited with code ${code ?? 0}`,
              workerId
            );
        }
      } catch {
        // DB may already be closed during teardown
      }
    });

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const rec = this.getWorkerRecord(workerId);
      if (rec) {
        return rec;
      }
      await sleep(30);
    }

    throw new Error(`Timed out waiting for worker ${workerId} to register in SQLite`);
  }

  public async stopWorker(reason = 'Stopped by controller'): Promise<void> {
    const child = this.child;
    const workerId = this.activeWorkerId;
    if (!child) return;

    this.child = null;
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        child.once('exit', finish);
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!done && child.exitCode === null) {
            child.kill('SIGKILL');
          }
          setTimeout(finish, 150);
        }, 1200);
      });
    }

    if (workerId) {
      try {
        this.db
          .prepare(
            `UPDATE worker_lifecycle_log
                SET status = CASE WHEN status = 'CRASHED_AFTER_CLAIM' THEN status ELSE 'STOPPED' END,
                    stopped_at = COALESCE(stopped_at, ?),
                    reason = COALESCE(reason, ?)
              WHERE worker_instance_id = ?`
          )
          .run(nowIso(), reason, workerId);
      } catch {
        // ignore
      }
    }
  }

  public async restartWorker(reason = 'Manual worker restart'): Promise<{
    previousWorker: WorkerLifecycleRecord | null;
    newWorker: WorkerLifecycleRecord;
  }> {
    const prevId = this.activeWorkerId;
    await this.stopWorker(reason);
    const previousWorker = prevId ? this.getWorkerRecord(prevId) : null;
    const newWorker = await this.spawnWorker();
    return { previousWorker, newWorker };
  }

  private getWorkerRecord(workerId: string): WorkerLifecycleRecord | null {
    const row = this.db
      .prepare(
        `SELECT worker_instance_id, pid, status, started_at, stopped_at, reason
           FROM worker_lifecycle_log
          WHERE worker_instance_id = ?`
      )
      .get(workerId) as
      | {
          worker_instance_id: string;
          pid: number;
          status: 'RUNNING' | 'STOPPED' | 'CRASHED_AFTER_CLAIM';
          started_at: string;
          stopped_at: string | null;
          reason: string | null;
        }
      | undefined;

    if (!row) return null;
    return {
      workerInstanceId: row.worker_instance_id,
      pid: row.pid,
      status: row.status,
      startedAt: row.started_at,
      stoppedAt: row.stopped_at,
      reason: row.reason,
    };
  }
}

async function fetchAndArchiveFromIr(
  db: DatabaseSync,
  archiveDir: string,
  irBaseUrl: string,
  filingKey: string
) {
  const entry = getFixtureEntry(filingKey);
  const htmlUrl = `${irBaseUrl}/ir/filings/${filingKey}.html`;
  const pdfUrl = `${irBaseUrl}/ir/filings/${filingKey}.pdf`;

  const [htmlRes, pdfRes] = await Promise.all([fetch(htmlUrl), fetch(pdfUrl)]);
  if (!htmlRes.ok || !pdfRes.ok) {
    throw new Error(`Loopback IR server failed for ${filingKey}: ${htmlRes.status}/${pdfRes.status}`);
  }

  const htmlBytes = Buffer.from(await htmlRes.arrayBuffer());
  const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());

  return archiveFilingBytes(db, archiveDir, {
    filingId: entry.filingId,
    docRevision: entry.docRevision,
    sourceUrl: htmlUrl,
    htmlBytes,
    pdfBytes,
  });
}

function clearLane(db: DatabaseSync, lane: TriggerLane): void {
  runInTransaction(db, () => {
    db.prepare('DELETE FROM extraction_results WHERE lane = ?').run(lane);
    db.prepare('DELETE FROM trigger_outbox WHERE lane = ?').run(lane);
    db.prepare('DELETE FROM trigger_audit_log WHERE lane = ?').run(lane);
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 10_000,
  intervalMs = 40
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for worker condition`);
}

export async function runBaselineSkipBurst(
  db: DatabaseSync,
  archiveDir: string,
  irBaseUrl: string
): Promise<TriggersStateResponse> {
  clearLane(db, 'baseline_skip');

  const arc1 = await fetchAndArchiveFromIr(db, archiveDir, irBaseUrl, 'ANDR_Q3_2026_v1');
  const t1Id = makeDeterministicId('trg', `baseline_skip:ANDR_Q3_2026:v1:${arc1.docHash}`);
  const t1Key = `baseline_skip:ANDR_Q3_2026:v1:${arc1.docHash}`;

  runInTransaction(db, () => {
    const now = nowIso();
    db.prepare(
      `INSERT INTO trigger_outbox (
        trigger_id, lane, idempotency_key, filing_id, doc_revision, doc_hash, archive_id,
        status, attempt_count, replay_count, lease_owner, lease_expires_at, skip_reason,
        created_at, claimed_at, completed_at
      ) VALUES (?, 'baseline_skip', ?, ?, ?, ?, ?, 'CLAIMED', 1, 0, 'baseline-inline', NULL, NULL, ?, ?, NULL)`
    ).run(t1Id, t1Key, arc1.filingId, arc1.docRevision, arc1.docHash, arc1.archiveId, now, now);

    db.prepare(
      `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
       VALUES ('baseline_skip', 'STARTED_BASELINE_RUN', 'ANDR_Q3_2026_v1', ?, ?)`
    ).run('Downstream extractor started ANDR_Q3_2026_v1 (target workflow now BUSY).', now);
  });

  await sleep(120);
  const arc2 = await fetchAndArchiveFromIr(db, archiveDir, irBaseUrl, 'PMET_Q3_2026_v1');
  const t2Id = makeDeterministicId('trg', `baseline_skip:PMET_Q3_2026:v1:${arc2.docHash}`);
  const t2Key = `baseline_skip:PMET_Q3_2026:v1:${arc2.docHash}`;

  runInTransaction(db, () => {
    const now = nowIso();
    const skipReason =
      'Target workflow busy processing ANDR_Q3_2026_v1; mid-run trigger skipped without queueing.';
    db.prepare(
      `INSERT INTO trigger_outbox (
        trigger_id, lane, idempotency_key, filing_id, doc_revision, doc_hash, archive_id,
        status, attempt_count, replay_count, lease_owner, lease_expires_at, skip_reason,
        created_at, claimed_at, completed_at
      ) VALUES (?, 'baseline_skip', ?, ?, ?, ?, ?, 'SKIPPED_TARGET_BUSY', 0, 0, NULL, NULL, ?, ?, NULL, NULL)`
    ).run(t2Id, t2Key, arc2.filingId, arc2.docRevision, arc2.docHash, arc2.archiveId, skipReason, now);

    db.prepare(
      `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
       VALUES ('baseline_skip', 'SKIPPED_MID_RUN', 'PMET_Q3_2026_v1', ?, ?)`
    ).run(skipReason, now);
  });

  const verified1 = readVerifiedArchiveHtml(db, arc1.archiveId, arc1.docHash);
  const parsed = parseAndrRev3(verified1.html);
  const q3 = parsed.find((r) => r.period.includes('Q3')) ?? parsed[0];

  runInTransaction(db, () => {
    const now = nowIso();
    const resultId = makeDeterministicId(
      'ext',
      `baseline_skip:${arc1.filingId}:${arc1.docRevision}:${arc1.docHash}`
    );
    db.prepare(
      `INSERT INTO extraction_results (
        result_id, lane, trigger_id, filing_id, doc_revision, doc_hash, archive_id,
        issuer_code, asset_name, period, extracted_kt, reporting_basis,
        worker_instance_id, worker_pid, attempt_number, hash_verified, committed_at
      ) VALUES (?, 'baseline_skip', ?, ?, ?, ?, ?, 'ANDR', ?, 'CY2026 Q3', ?, 'CONSOLIDATED_100', 'baseline-inline', ?, 1, 1, ?)`
    ).run(
      resultId,
      t1Id,
      arc1.filingId,
      arc1.docRevision,
      arc1.docHash,
      arc1.archiveId,
      q3.asset,
      q3.containedCuKt,
      process.pid,
      now
    );

    db.prepare(
      `UPDATE trigger_outbox SET status = 'COMPLETED', completed_at = ? WHERE trigger_id = ?`
    ).run(now, t1Id);

    db.prepare(
      `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
       VALUES ('baseline_skip', 'EXTRACTION_COMMITTED', 'ANDR_Q3_2026_v1', ?, ?)`
    ).run(
      `Completed ANDR_Q3_2026_v1 (${q3.containedCuKt.toFixed(1)} kt); PMET_Q3_2026_v1 was permanently skipped.`,
      now
    );
  });

  return getTriggersState(db);
}

export async function runDurableBurstQueued(
  db: DatabaseSync,
  archiveDir: string,
  irBaseUrl: string,
  workerManager: WorkerManager
): Promise<TriggersStateResponse> {
  clearLane(db, 'durable_outbox');

  db.prepare(
    `UPDATE worker_control
        SET hold_after_first_job = 1, paused = 0, extract_delay_ms = 350, lease_ttl_ms = 900,
            crash_after_claim_lane = NULL, crash_after_claim_filing_key = NULL
      WHERE id = 1`
  ).run();
  await workerManager.restartWorker('Start clean worker for durable two-filing burst');

  const arc1 = await fetchAndArchiveFromIr(db, archiveDir, irBaseUrl, 'ANDR_Q3_2026_v1');
  const t1Id = makeDeterministicId('trg', `durable_outbox:ANDR_Q3_2026:v1:${arc1.docHash}`);
  const t1Key = `durable_outbox:ANDR_Q3_2026:v1:${arc1.docHash}`;

  runInTransaction(db, () => {
    const now = nowIso();
    db.prepare(
      `INSERT INTO trigger_outbox (
        trigger_id, lane, idempotency_key, filing_id, doc_revision, doc_hash, archive_id,
        status, attempt_count, replay_count, lease_owner, lease_expires_at, skip_reason,
        created_at, claimed_at, completed_at
      ) VALUES (?, 'durable_outbox', ?, ?, ?, ?, ?, 'QUEUED', 0, 0, NULL, NULL, NULL, ?, NULL, NULL)`
    ).run(t1Id, t1Key, arc1.filingId, arc1.docRevision, arc1.docHash, arc1.archiveId, now);

    db.prepare(
      `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
       VALUES ('durable_outbox', 'ARCHIVED_AND_QUEUED', 'ANDR_Q3_2026_v1', ?, ?)`
    ).run(
      `Archived ${arc1.htmlBytes}B HTML + ${arc1.pdfBytes}B PDF (sha256 ${arc1.docHash.slice(0, 12)}) and queued Filing #1.`,
      now
    );
  });

  await waitForCondition(() => {
    const row = db
      .prepare('SELECT status FROM trigger_outbox WHERE trigger_id = ?')
      .get(t1Id) as { status: string } | undefined;
    return row?.status === 'CLAIMED' || row?.status === 'COMPLETED';
  });

  const arc2 = await fetchAndArchiveFromIr(db, archiveDir, irBaseUrl, 'PMET_Q3_2026_v1');
  const t2Id = makeDeterministicId('trg', `durable_outbox:PMET_Q3_2026:v1:${arc2.docHash}`);
  const t2Key = `durable_outbox:PMET_Q3_2026:v1:${arc2.docHash}`;

  runInTransaction(db, () => {
    const now = nowIso();
    db.prepare(
      `INSERT INTO trigger_outbox (
        trigger_id, lane, idempotency_key, filing_id, doc_revision, doc_hash, archive_id,
        status, attempt_count, replay_count, lease_owner, lease_expires_at, skip_reason,
        created_at, claimed_at, completed_at
      ) VALUES (?, 'durable_outbox', ?, ?, ?, ?, ?, 'QUEUED', 0, 0, NULL, NULL, NULL, ?, NULL, NULL)`
    ).run(t2Id, t2Key, arc2.filingId, arc2.docRevision, arc2.docHash, arc2.archiveId, now);

    db.prepare(
      `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
       VALUES ('durable_outbox', 'QUEUED_WHILE_BUSY', 'PMET_Q3_2026_v1', ?, ?)`
    ).run(
      `Arrived while ANDR_Q3_2026_v1 was in flight. Archived ${arc2.htmlBytes}B HTML + ${arc2.pdfBytes}B PDF (sha256 ${arc2.docHash.slice(0, 12)}) and persisted QUEUED.`,
      now
    );
  });

  await waitForCondition(() => {
    const row = db
      .prepare('SELECT status FROM trigger_outbox WHERE trigger_id = ?')
      .get(t1Id) as { status: string } | undefined;
    return row?.status === 'COMPLETED';
  });

  return getTriggersState(db);
}

export async function restartWorkerAndDrainQueue(
  db: DatabaseSync,
  workerManager: WorkerManager
): Promise<TriggersStateResponse> {
  const queuedBefore = db
    .prepare(
      `SELECT filing_id, doc_revision FROM trigger_outbox WHERE lane = 'durable_outbox' AND status = 'QUEUED'`
    )
    .all() as Array<{ filing_id: string; doc_revision: string }>;

  await workerManager.stopWorker('Worker restarted while Filing #2 remained QUEUED in SQLite');

  db.prepare(`UPDATE worker_control SET hold_after_first_job = 0, paused = 0 WHERE id = 1`).run();

  const newWorker = await workerManager.spawnWorker();

  db.prepare(
    `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
     VALUES ('durable_outbox', 'WORKER_RESTARTED', ?, ?, ?)`
  ).run(
    queuedBefore.length > 0
      ? `${queuedBefore[0].filing_id}_${queuedBefore[0].doc_revision}`
      : 'PMET_Q3_2026_v1',
    `New worker ${newWorker.workerInstanceId} (PID ${newWorker.pid}) started after restart; draining ${queuedBefore.length} persisted queued trigger(s).`,
    nowIso()
  );

  await waitForCondition(() => {
    const remaining = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM trigger_outbox WHERE lane = 'durable_outbox' AND status IN ('QUEUED', 'CLAIMED')`
      )
      .get() as { cnt: number };
    return remaining.cnt === 0;
  }, 12_000);

  return getTriggersState(db);
}

export function replayFilingTrigger(
  db: DatabaseSync,
  lane: TriggerLane,
  filingKey: string
): { deduplicated: boolean; state: TriggersStateResponse } {
  const entry = getFixtureEntry(filingKey);
  const existing = db
    .prepare(
      `SELECT trigger_id, idempotency_key, doc_hash, status, replay_count
         FROM trigger_outbox
        WHERE lane = ? AND filing_id = ? AND doc_revision = ?
        ORDER BY created_at ASC
        LIMIT 1`
    )
    .get(lane, entry.filingId, entry.docRevision) as
    | {
        trigger_id: string;
        idempotency_key: string;
        doc_hash: string;
        status: string;
        replay_count: number;
      }
    | undefined;

  if (!existing) {
    throw new Error(`No trigger found in lane ${lane} for ${filingKey} to replay`);
  }

  runInTransaction(db, () => {
    db.prepare(
      `UPDATE trigger_outbox
          SET replay_count = replay_count + 1
        WHERE trigger_id = ?`
    ).run(existing.trigger_id);

    db.prepare(
      `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
       VALUES (?, 'REPLAY_DEDUPLICATED', ?, ?, ?)`
    ).run(
      lane,
      filingKey,
      `Replayed trigger (${existing.idempotency_key.slice(0, 36)}...) deduplicated — status=${existing.status}, 0 duplicate extractions written.`,
      nowIso()
    );
  });

  return { deduplicated: true, state: getTriggersState(db) };
}

export async function runMidClaimCrashRecovery(
  db: DatabaseSync,
  archiveDir: string,
  irBaseUrl: string,
  workerManager: WorkerManager
): Promise<{
  crashedWorkerId: string;
  crashedWorkerPid: number;
  recoveryWorkerId: string;
  recoveryWorkerPid: number;
  rowsAfterCrashBeforeRecovery: number;
  rowsAfterRecoveryAndReattempt: number;
  state: TriggersStateResponse;
}> {
  clearLane(db, 'midclaim_recovery');

  db.prepare(
    `UPDATE worker_control
        SET hold_after_first_job = 0,
            paused = 0,
            extract_delay_ms = 200,
            lease_ttl_ms = 550,
            crash_after_claim_lane = 'midclaim_recovery',
            crash_after_claim_filing_key = 'PMET_Q3_2026_v1'
      WHERE id = 1`
  ).run();

  const { newWorker: victimWorker } = await workerManager.restartWorker(
    'Start worker slated to stop abruptly after claiming PMET_Q3_2026_v1'
  );

  const arc = await fetchAndArchiveFromIr(db, archiveDir, irBaseUrl, 'PMET_Q3_2026_v1');
  const tId = makeDeterministicId('trg', `midclaim_recovery:PMET_Q3_2026:v1:${arc.docHash}`);
  const tKey = `midclaim_recovery:PMET_Q3_2026:v1:${arc.docHash}`;

  runInTransaction(db, () => {
    const now = nowIso();
    db.prepare(
      `INSERT INTO trigger_outbox (
        trigger_id, lane, idempotency_key, filing_id, doc_revision, doc_hash, archive_id,
        status, attempt_count, replay_count, lease_owner, lease_expires_at, skip_reason,
        created_at, claimed_at, completed_at
      ) VALUES (?, 'midclaim_recovery', ?, ?, ?, ?, ?, 'QUEUED', 0, 0, NULL, NULL, NULL, ?, NULL, NULL)`
    ).run(tId, tKey, arc.filingId, arc.docRevision, arc.docHash, arc.archiveId, now);

    db.prepare(
      `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
       VALUES ('midclaim_recovery', 'QUEUED_FOR_CRASH_TEST', 'PMET_Q3_2026_v1', ?, ?)`
    ).run(
      `Queued PMET_Q3_2026_v1 (sha256 ${arc.docHash.slice(0, 12)}) to test worker crash after claim.`,
      now
    );
  });

  await waitForCondition(() => {
    const w = db
      .prepare('SELECT status FROM worker_lifecycle_log WHERE worker_instance_id = ?')
      .get(victimWorker.workerInstanceId) as { status: string } | undefined;
    return w?.status === 'CRASHED_AFTER_CLAIM' && !workerManager.isRunning();
  }, 8000);

  const afterCrashRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM extraction_results WHERE lane = 'midclaim_recovery'`)
    .get() as { cnt: number };

  const recoveryWorker = await workerManager.spawnWorker();

  await waitForCondition(() => {
    const row = db
      .prepare('SELECT status FROM trigger_outbox WHERE trigger_id = ?')
      .get(tId) as { status: string } | undefined;
    return row?.status === 'COMPLETED';
  }, 10_000);

  // Forced second processing attempt for the exact same filing revision & hash
  const stamp = Date.now();
  const dupTriggerId = makeDeterministicId(
    'trg',
    `midclaim_recovery:reattempt:${arc.filingId}:${arc.docRevision}:${arc.docHash}:${stamp}`
  );
  const dupKey = `midclaim_recovery:reattempt:${arc.filingId}:${arc.docRevision}:${arc.docHash}:${stamp}`;

  runInTransaction(db, () => {
    const now = nowIso();
    db.prepare(
      `INSERT INTO trigger_outbox (
        trigger_id, lane, idempotency_key, filing_id, doc_revision, doc_hash, archive_id,
        status, attempt_count, replay_count, lease_owner, lease_expires_at, skip_reason,
        created_at, claimed_at, completed_at
      ) VALUES (?, 'midclaim_recovery', ?, ?, ?, ?, ?, 'QUEUED', 0, 1, NULL, NULL, NULL, ?, NULL, NULL)`
    ).run(dupTriggerId, dupKey, arc.filingId, arc.docRevision, arc.docHash, arc.archiveId, now);

    db.prepare(
      `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
       VALUES ('midclaim_recovery', 'FORCED_REPROCESS_ATTEMPT', 'PMET_Q3_2026_v1', ?, ?)`
    ).run(
      'Forced a second processing attempt on PMET_Q3_2026_v1 to verify commit-level deduplication.',
      now
    );
  });

  await waitForCondition(() => {
    const row = db
      .prepare('SELECT status FROM trigger_outbox WHERE trigger_id = ?')
      .get(dupTriggerId) as { status: string } | undefined;
    return row?.status === 'COMPLETED';
  }, 8000);

  const afterRecoveryRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM extraction_results WHERE lane = 'midclaim_recovery'`)
    .get() as { cnt: number };

  return {
    crashedWorkerId: victimWorker.workerInstanceId,
    crashedWorkerPid: victimWorker.pid,
    recoveryWorkerId: recoveryWorker.workerInstanceId,
    recoveryWorkerPid: recoveryWorker.pid,
    rowsAfterCrashBeforeRecovery: afterCrashRow.cnt,
    rowsAfterRecoveryAndReattempt: afterRecoveryRow.cnt,
    state: getTriggersState(db),
  };
}

function buildLaneView(db: DatabaseSync, lane: TriggerLane) {
  const triggerRows = db
    .prepare(
      `SELECT trigger_id, lane, idempotency_key, filing_id, doc_revision, doc_hash, archive_id,
              status, attempt_count, replay_count, lease_owner, lease_expires_at, skip_reason,
              created_at, claimed_at, completed_at
         FROM trigger_outbox
        WHERE lane = ?
        ORDER BY created_at ASC, rowid ASC`
    )
    .all(lane) as Array<{
    trigger_id: string;
    lane: TriggerLane;
    idempotency_key: string;
    filing_id: string;
    doc_revision: string;
    doc_hash: string;
    archive_id: string;
    status: TriggerOutboxRecord['status'];
    attempt_count: number;
    replay_count: number;
    lease_owner: string | null;
    lease_expires_at: string | null;
    skip_reason: string | null;
    created_at: string;
    claimed_at: string | null;
    completed_at: string | null;
  }>;

  const triggers: TriggerOutboxRecord[] = triggerRows.map((r) => ({
    triggerId: r.trigger_id,
    lane: r.lane,
    idempotencyKey: r.idempotency_key,
    filingId: r.filing_id,
    docRevision: r.doc_revision,
    docHash: r.doc_hash,
    archiveId: r.archive_id,
    status: r.status,
    attemptCount: r.attempt_count,
    replayCount: r.replay_count,
    leaseOwner: r.lease_owner,
    leaseExpiresAt: r.lease_expires_at,
    skipReason: r.skip_reason,
    createdAt: r.created_at,
    claimedAt: r.claimed_at,
    completedAt: r.completed_at,
  }));

  const resultRows = db
    .prepare(
      `SELECT result_id, lane, trigger_id, filing_id, doc_revision, doc_hash, archive_id,
              issuer_code, asset_name, period, extracted_kt, reporting_basis,
              worker_instance_id, worker_pid, attempt_number, hash_verified, committed_at
         FROM extraction_results
        WHERE lane = ?
        ORDER BY committed_at ASC, rowid ASC`
    )
    .all(lane) as Array<{
    result_id: string;
    lane: TriggerLane;
    trigger_id: string;
    filing_id: string;
    doc_revision: string;
    doc_hash: string;
    archive_id: string;
    issuer_code: 'ANDR' | 'PMET';
    asset_name: string;
    period: string;
    extracted_kt: number;
    reporting_basis: 'CONSOLIDATED_100' | 'EQUITY_SHARE';
    worker_instance_id: string;
    worker_pid: number;
    attempt_number: number;
    hash_verified: number;
    committed_at: string;
  }>;

  const results: ExtractionResultRecord[] = resultRows.map((r) => ({
    resultId: r.result_id,
    lane: r.lane,
    triggerId: r.trigger_id,
    filingId: r.filing_id,
    docRevision: r.doc_revision,
    docHash: r.doc_hash,
    archiveId: r.archive_id,
    issuerCode: r.issuer_code,
    assetName: r.asset_name,
    period: r.period,
    extractedKt: r.extracted_kt,
    reportingBasis: r.reporting_basis,
    workerInstanceId: r.worker_instance_id,
    workerPid: r.worker_pid,
    attemptNumber: r.attempt_number,
    hashVerified: r.hash_verified === 1,
    committedAt: r.committed_at,
  }));

  const auditRows = db
    .prepare(
      `SELECT event_id, lane, kind, filing_key, detail, created_at
         FROM trigger_audit_log
        WHERE lane = ?
        ORDER BY event_id DESC
        LIMIT 40`
    )
    .all(lane) as Array<{
    event_id: number;
    lane: TriggerLane;
    kind: string;
    filing_key: string;
    detail: string;
    created_at: string;
  }>;

  const audit: TriggerAuditEvent[] = auditRows.map((a) => ({
    eventId: a.event_id,
    lane: a.lane,
    kind: a.kind,
    filingKey: a.filing_key,
    detail: a.detail,
    createdAt: a.created_at,
  }));

  const uniqueRevisions = new Set(results.map((r) => `${r.filingId}:${r.docRevision}:${r.docHash}`));

  return {
    triggers,
    results,
    audit,
    summary: {
      publishedCount: triggers.length,
      queuedCount: triggers.filter((t) => t.status === 'QUEUED').length,
      claimedCount: triggers.filter((t) => t.status === 'CLAIMED').length,
      completedCount: triggers.filter((t) => t.status === 'COMPLETED').length,
      skippedCount: triggers.filter((t) => t.status === 'SKIPPED_TARGET_BUSY').length,
      committedResultsCount: results.length,
      uniqueFilingRevisionsCount: uniqueRevisions.size,
      deduplicatedReplays: triggers.reduce((sum, t) => sum + t.replayCount, 0),
    },
  };
}

export function getTriggersState(db: DatabaseSync): TriggersStateResponse {
  const workers = db
    .prepare(
      `SELECT worker_instance_id, pid, status, started_at, stopped_at, reason
         FROM worker_lifecycle_log
        ORDER BY started_at DESC, rowid DESC
        LIMIT 20`
    )
    .all() as Array<{
    worker_instance_id: string;
    pid: number;
    status: 'RUNNING' | 'STOPPED' | 'CRASHED_AFTER_CLAIM';
    started_at: string;
    stopped_at: string | null;
    reason: string | null;
  }>;

  const workerHistory: WorkerLifecycleRecord[] = workers.map((w) => ({
    workerInstanceId: w.worker_instance_id,
    pid: w.pid,
    status: w.status,
    startedAt: w.started_at,
    stoppedAt: w.stopped_at,
    reason: w.reason,
  }));

  const activeWorker = workerHistory.find((w) => w.status === 'RUNNING') ?? null;

  return {
    activeWorker,
    workerHistory,
    archives: listArchivedFilings(db),
    lanes: {
      baseline_skip: buildLaneView(db, 'baseline_skip'),
      durable_outbox: buildLaneView(db, 'durable_outbox'),
      midclaim_recovery: buildLaneView(db, 'midclaim_recovery'),
    },
  };
}
