import type { DatabaseSync } from 'node:sqlite';
import { readVerifiedArchiveHtml } from './archive.js';
import { getDefaultDbPath, makeDeterministicId, openDatabase, runInTransaction } from './db.js';
import { parsePmetFiling } from './parsers/pmetParser.js';
import { parseAndrRev3 } from './parsers/rev3.js';

const dbPath = getDefaultDbPath();
const workerId = process.env.WORKER_ID || `wrk-${process.pid}-${Date.now()}`;

const db: DatabaseSync = openDatabase(dbPath);
let shuttingDown = false;
let completedDurableCount = 0;

function nowIso(): string {
  return new Date().toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function registerStart(): void {
  db.prepare(
    `INSERT OR REPLACE INTO worker_lifecycle_log (worker_instance_id, pid, status, started_at, stopped_at, reason)
     VALUES (?, ?, 'RUNNING', ?, NULL, 'Worker process started')`
  ).run(workerId, process.pid, nowIso());
}

function registerStop(status: 'STOPPED' | 'CRASHED_AFTER_CLAIM', reason: string): void {
  try {
    db.prepare(
      `UPDATE worker_lifecycle_log
          SET status = ?, stopped_at = ?, reason = ?
        WHERE worker_instance_id = ?`
    ).run(status, nowIso(), reason, workerId);
  } catch {
    // Ignore DB errors during abrupt shutdown
  }
}

process.on('SIGTERM', () => {
  shuttingDown = true;
  registerStop('STOPPED', 'Graceful SIGTERM shutdown');
  try {
    db.close();
  } catch {
    // ignore
  }
  process.exit(0);
});

process.on('SIGINT', () => {
  shuttingDown = true;
  registerStop('STOPPED', 'Graceful SIGINT shutdown');
  try {
    db.close();
  } catch {
    // ignore
  }
  process.exit(0);
});

interface WorkerControlRow {
  hold_after_first_job: number;
  paused: number;
  extract_delay_ms: number;
  lease_ttl_ms: number;
  crash_after_claim_lane: string | null;
  crash_after_claim_filing_key: string | null;
}

interface ClaimedTrigger {
  triggerId: string;
  lane: 'durable_outbox' | 'midclaim_recovery';
  filingId: string;
  docRevision: string;
  docHash: string;
  archiveId: string;
  attemptCount: number;
  wasReclaimed: boolean;
}

function getControl(): WorkerControlRow {
  const row = db
    .prepare(
      `SELECT hold_after_first_job, paused, extract_delay_ms, lease_ttl_ms,
              crash_after_claim_lane, crash_after_claim_filing_key
         FROM worker_control
        WHERE id = 1`
    )
    .get() as WorkerControlRow | undefined;

  return (
    row ?? {
      hold_after_first_job: 0,
      paused: 0,
      extract_delay_ms: 420,
      lease_ttl_ms: 900,
      crash_after_claim_lane: null,
      crash_after_claim_filing_key: null,
    }
  );
}

function tryClaimNext(control: WorkerControlRow): ClaimedTrigger | null {
  return runInTransaction(db, () => {
    const now = nowIso();
    const lanes: Array<'durable_outbox' | 'midclaim_recovery'> = [
      'midclaim_recovery',
      'durable_outbox',
    ];

    for (const lane of lanes) {
      if (
        lane === 'durable_outbox' &&
        control.hold_after_first_job === 1 &&
        completedDurableCount >= 1
      ) {
        continue;
      }

      const active = db
        .prepare(
          `SELECT trigger_id
             FROM trigger_outbox
            WHERE lane = ?
              AND status = 'CLAIMED'
              AND lease_expires_at > ?
            LIMIT 1`
        )
        .get(lane, now) as { trigger_id: string } | undefined;

      if (active) {
        continue;
      }

      const candidate = db
        .prepare(
          `SELECT trigger_id, lane, filing_id, doc_revision, doc_hash, archive_id, status, attempt_count
             FROM trigger_outbox
            WHERE lane = ?
              AND (
                (status = 'CLAIMED' AND lease_expires_at <= ?)
                OR status = 'QUEUED'
              )
            ORDER BY CASE WHEN status = 'CLAIMED' THEN 0 ELSE 1 END ASC, created_at ASC, rowid ASC
            LIMIT 1`
        )
        .get(lane, now) as
        | {
            trigger_id: string;
            lane: 'durable_outbox' | 'midclaim_recovery';
            filing_id: string;
            doc_revision: string;
            doc_hash: string;
            archive_id: string;
            status: string;
            attempt_count: number;
          }
        | undefined;

      if (!candidate) {
        continue;
      }

      const wasReclaimed = candidate.status === 'CLAIMED';
      const nextAttempt = candidate.attempt_count + 1;
      const leaseExpiresAt = new Date(Date.now() + control.lease_ttl_ms).toISOString();

      db.prepare(
        `UPDATE trigger_outbox
            SET status = 'CLAIMED',
                attempt_count = ?,
                lease_owner = ?,
                claimed_at = ?,
                lease_expires_at = ?
          WHERE trigger_id = ?`
      ).run(nextAttempt, workerId, now, leaseExpiresAt, candidate.trigger_id);

      const filingKey = `${candidate.filing_id}_${candidate.doc_revision}`;
      db.prepare(
        `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        lane,
        wasReclaimed ? 'LEASE_RECLAIMED' : 'JOB_CLAIMED',
        filingKey,
        wasReclaimed
          ? `${workerId} (PID ${process.pid}) reclaimed expired lease on ${filingKey} (attempt #${nextAttempt}).`
          : `${workerId} (PID ${process.pid}) claimed ${filingKey} (attempt #${nextAttempt}).`,
        now
      );

      return {
        triggerId: candidate.trigger_id,
        lane: candidate.lane,
        filingId: candidate.filing_id,
        docRevision: candidate.doc_revision,
        docHash: candidate.doc_hash,
        archiveId: candidate.archive_id,
        attemptCount: nextAttempt,
        wasReclaimed,
      };
    }

    return null;
  });
}

async function processClaimedJob(job: ClaimedTrigger, control: WorkerControlRow): Promise<void> {
  const filingKey = `${job.filingId}_${job.docRevision}`;

  if (
    control.crash_after_claim_lane === job.lane &&
    control.crash_after_claim_filing_key === filingKey &&
    job.attemptCount === 1
  ) {
    runInTransaction(db, () => {
      db.prepare(
        `UPDATE worker_control
            SET crash_after_claim_lane = NULL, crash_after_claim_filing_key = NULL
          WHERE id = 1`
      ).run();

      db.prepare(
        `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
         VALUES (?, 'WORKER_CRASHED_AFTER_CLAIM', ?, ?, ?)`
      ).run(
        job.lane,
        filingKey,
        `${workerId} (PID ${process.pid}) stopped abruptly after claiming ${filingKey} (before commit; 0 rows written).`,
        nowIso()
      );
    });
    registerStop(
      'CRASHED_AFTER_CLAIM',
      `Stopped abruptly after claiming ${filingKey} (pre-commit recovery test)`
    );
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(137);
  }

  if (control.extract_delay_ms > 0) {
    await sleep(control.extract_delay_ms);
  }

  const verified = readVerifiedArchiveHtml(db, job.archiveId, job.docHash);

  let issuerCode: 'ANDR' | 'PMET';
  let assetName: string;
  let period: string;
  let extractedKt: number;
  let reportingBasis: 'CONSOLIDATED_100' | 'EQUITY_SHARE';

  if (job.filingId.startsWith('ANDR')) {
    const rows = parseAndrRev3(verified.html);
    const q3 = rows.find((r) => r.period.includes('Q3')) ?? rows[0];
    issuerCode = 'ANDR';
    assetName = q3.asset;
    period = 'CY2026 Q3';
    extractedKt = q3.containedCuKt;
    reportingBasis = 'CONSOLIDATED_100';
  } else {
    const rows = parsePmetFiling(verified.html);
    const row = rows[0];
    issuerCode = 'PMET';
    assetName = row.asset;
    period = 'CY2026 Q3';
    extractedKt = row.attributableContainedCuKt;
    reportingBasis = 'EQUITY_SHARE';
  }

  runInTransaction(db, () => {
    const now = nowIso();
    const existingResult = db
      .prepare(
        `SELECT result_id
           FROM extraction_results
          WHERE lane = ? AND filing_id = ? AND doc_revision = ? AND doc_hash = ?`
      )
      .get(job.lane, job.filingId, job.docRevision, job.docHash) as
      | { result_id: string }
      | undefined;

    if (!existingResult) {
      const resultId = makeDeterministicId(
        'ext',
        `${job.lane}:${job.filingId}:${job.docRevision}:${job.docHash}`
      );
      db.prepare(
        `INSERT INTO extraction_results (
          result_id, lane, trigger_id, filing_id, doc_revision, doc_hash, archive_id,
          issuer_code, asset_name, period, extracted_kt, reporting_basis,
          worker_instance_id, worker_pid, attempt_number, hash_verified, committed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(
        resultId,
        job.lane,
        job.triggerId,
        job.filingId,
        job.docRevision,
        job.docHash,
        job.archiveId,
        issuerCode,
        assetName,
        period,
        extractedKt,
        reportingBasis,
        workerId,
        process.pid,
        job.attemptCount,
        now
      );

      db.prepare(
        `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
         VALUES (?, 'EXTRACTION_COMMITTED', ?, ?, ?)`
      ).run(
        job.lane,
        filingKey,
        `${workerId} (PID ${process.pid}) verified archive SHA-256 and committed ${extractedKt.toFixed(1)} kt for ${filingKey} (attempt #${job.attemptCount}).`,
        now
      );
    } else {
      db.prepare(
        `INSERT INTO trigger_audit_log (lane, kind, filing_key, detail, created_at)
         VALUES (?, 'COMMIT_DEDUPLICATED', ?, ?, ?)`
      ).run(
        job.lane,
        filingKey,
        `${workerId} (PID ${process.pid}) detected already-committed result for ${filingKey}; skipped duplicate write.`,
        now
      );
    }

    db.prepare(
      `UPDATE trigger_outbox
          SET status = 'COMPLETED',
              completed_at = ?,
              lease_owner = ?,
              lease_expires_at = NULL
        WHERE trigger_id = ?`
    ).run(now, workerId, job.triggerId);
  });

  if (job.lane === 'durable_outbox') {
    completedDurableCount += 1;
  }
}

async function loop(): Promise<void> {
  registerStart();
  while (!shuttingDown) {
    try {
      const control = getControl();
      if (control.paused === 1) {
        await sleep(50);
        continue;
      }

      const job = tryClaimNext(control);
      if (job) {
        await processClaimedJob(job, control);
      } else {
        await sleep(50);
      }
    } catch (err) {
      if (!shuttingDown) {
        console.error(`[worker ${workerId}] loop error:`, err);
        await sleep(100);
      }
    }
  }
}

void loop();
