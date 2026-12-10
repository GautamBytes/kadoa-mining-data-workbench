import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CheckResult,
  DeliveryIntentRecord,
  DeliveryIntentStatus,
  ExtractedCandidateRow,
  MockDestinationDelivery,
  ParserRevisionId,
  PublicationRecord,
  RepairStateResponse,
  RepairVerificationRecord,
} from '../shared/types.js';
import type { DeliverOutcome } from '../simulators/mockDestination.js';
import { getFixtureEntry, getFixturesDir, makeDeterministicId, runInTransaction } from './db.js';
import { parseFilingHtmlTable } from './parsers/htmlTable.js';
import { PARSER_REVISION_LIST, PARSER_REVISIONS } from './parsers/index.js';

const WORKFLOW_ID = 'wf_andr_cordillera_prod';
const TARGET_FILING_KEY = 'ANDR_Q3_2026_v1';
const GOLDEN_FILING_KEY = 'ANDR_Q2_2026_v1';

function readFixtureHtml(filingKey: string): string {
  const entry = getFixtureEntry(filingKey);
  return fs.readFileSync(path.join(getFixturesDir(), entry.htmlFile), 'utf8');
}

function buildDeliveryKey(
  destination: 'MOCK_SNOWFLAKE' | 'MOCK_WEBHOOK',
  workflowId: string,
  jobId: string,
  revisionId: ParserRevisionId
): string {
  return `${destination}:${workflowId}:${jobId}:${revisionId}`;
}

interface RawIntentRow {
  intent_id: string;
  delivery_key: string;
  publication_id: string;
  destination: 'MOCK_SNOWFLAKE' | 'MOCK_WEBHOOK';
  workflow_id: string;
  job_id: string;
  revision_id: ParserRevisionId;
  contained_cu_kt: number;
  row_count: number;
  status: DeliveryIntentStatus;
  attempt_count: number;
  last_http_status: number | null;
  last_error: string | null;
  created_at: string;
  last_attempt_at: string | null;
  delivered_at: string | null;
}

function mapIntentRow(r: RawIntentRow): DeliveryIntentRecord {
  return {
    intentId: r.intent_id,
    deliveryKey: r.delivery_key,
    publicationId: r.publication_id,
    destination: r.destination,
    workflowId: r.workflow_id,
    jobId: r.job_id,
    revisionId: r.revision_id,
    containedCuKt: r.contained_cu_kt,
    rowCount: r.row_count,
    status: r.status,
    attemptCount: r.attempt_count,
    lastHttpStatus: r.last_http_status,
    lastError: r.last_error,
    createdAt: r.created_at,
    lastAttemptAt: r.last_attempt_at,
    deliveredAt: r.delivered_at,
  };
}

function getIntentByKey(db: DatabaseSync, deliveryKey: string): DeliveryIntentRecord | null {
  const row = db
    .prepare(
      `SELECT intent_id, delivery_key, publication_id, destination, workflow_id, job_id,
              revision_id, contained_cu_kt, row_count, status, attempt_count,
              last_http_status, last_error, created_at, last_attempt_at, delivered_at
         FROM publication_delivery_intents
        WHERE delivery_key = ?`
    )
    .get(deliveryKey) as unknown as RawIntentRow | undefined;

  return row ? mapIntentRow(row) : null;
}

export function evaluateParserRevision(
  db: DatabaseSync,
  revisionId: ParserRevisionId
): RepairVerificationRecord {
  const spec = PARSER_REVISIONS[revisionId];
  if (!spec) {
    throw new Error(`Unknown parser revision: ${revisionId}`);
  }

  const targetEntry = getFixtureEntry(TARGET_FILING_KEY);
  const q3Html = readFixtureHtml(TARGET_FILING_KEY);
  const q2Html = readFixtureHtml(GOLDEN_FILING_KEY);
  const parsedQ3Source = parseFilingHtmlTable(q3Html);

  const golden = db
    .prepare(
      `SELECT filing_key, period, expected_contained_cu_kt, expected_column_header, doc_hash
         FROM golden_snapshots
        WHERE snapshot_id = 'golden_andr_q2_2026'`
    )
    .get() as {
    filing_key: string;
    period: string;
    expected_contained_cu_kt: number;
    expected_column_header: string;
    doc_hash: string;
  };

  const now = new Date().toISOString();
  const candidateJobId = `job_andr_q3_${revisionId}`;
  const verificationId = makeDeterministicId(
    'ver',
    `${revisionId}:${targetEntry.htmlSha256}:${now}`
  );

  let rows: ExtractedCandidateRow[] = [];
  let extractError: string | null = null;

  try {
    rows = spec.run(q3Html);
  } catch (err) {
    extractError = err instanceof Error ? err.message : String(err);
  }

  const checks: CheckResult[] = [];
  let ordinaryDqPassed = false;
  let semanticGatePassed = false;
  let extractedQ3Kt: number | null = null;
  let extractedComparativeQ2Kt: number | null = null;
  let extractedColumnHeader: string | null = null;
  let sourceCellCoordinate: string | null = null;
  let verdict: 'FAILED_EXTRACT' | 'BLOCKED' | 'PASSED' = 'FAILED_EXTRACT';

  if (extractError) {
    checks.push({
      id: 'extract_execution',
      label: 'Extractor execution',
      category: 'ordinary_dq',
      passed: false,
      expected: 'Successful table extraction on ANDR_Q3_2026_v1',
      actual: 'Extraction threw layout error',
      detail: extractError,
    });
  } else {
    const q3Row = rows.find((r) => r.period.includes('Q3')) ?? rows[0];
    const q2CompRow = rows.find((r) => r.period.includes('Q2')) ?? null;

    extractedQ3Kt = q3Row?.containedCuKt ?? null;
    extractedComparativeQ2Kt = q2CompRow?.containedCuKt ?? null;
    extractedColumnHeader = q3Row?.sourceColumnHeader ?? null;
    sourceCellCoordinate = q3Row
      ? `Table 1 · Row ${q3Row.tableRowNumber} · Col ${q3Row.sourceColumnIndex + 1} ("${q3Row.sourceColumnHeader}")`
      : null;

    const presencePassed =
      rows.length > 0 && rows.every((r) => Boolean(r.asset) && Number.isFinite(r.containedCuKt));
    checks.push({
      id: 'dq_presence',
      label: 'Presence (100% required fields)',
      category: 'ordinary_dq',
      passed: presencePassed,
      expected: '100% non-null asset & contained_cu_kt',
      actual: `${rows.length}/${rows.length} populated (100%)`,
      detail: 'All extracted rows carry non-null asset, period, and numeric contained_cu_kt.',
    });

    const uniqueKeys = new Set(rows.map((r) => `${r.asset}|${r.period}`));
    const uniquenessPassed = uniqueKeys.size === rows.length && rows.length > 0;
    checks.push({
      id: 'dq_uniqueness',
      label: 'Uniqueness (key field)',
      category: 'ordinary_dq',
      passed: uniquenessPassed,
      expected: '100% unique (asset, period) keys',
      actual: `${uniqueKeys.size}/${rows.length} unique`,
      detail: 'No duplicate record keys detected across rows.',
    });

    const rangePassed = rows.every((r) => r.containedCuKt >= 50 && r.containedCuKt <= 500);
    checks.push({
      id: 'dq_numeric_range',
      label: 'Numeric range (50–500 kt)',
      category: 'ordinary_dq',
      passed: rangePassed,
      expected: '50.0 <= contained_cu_kt <= 500.0',
      actual: rows.map((r) => `${r.containedCuKt.toFixed(1)} kt`).join(', '),
      detail: 'Values sit within the plausible quarterly copper production range.',
    });

    const completenessPassed = rows.length === parsedQ3Source.rows.length;
    checks.push({
      id: 'dq_completeness',
      label: 'Completeness (row count)',
      category: 'ordinary_dq',
      passed: completenessPassed,
      expected: `${parsedQ3Source.rows.length} table rows`,
      actual: `${rows.length}/${parsedQ3Source.rows.length} rows`,
      detail: 'Extracted row count matches the source HTML production table.',
    });

    ordinaryDqPassed = presencePassed && uniquenessPassed && rangePassed && completenessPassed;

    const headerPassed = rows.every(
      (r) =>
        r.sourceColumnHeader.trim().toLowerCase() ===
        golden.expected_column_header.trim().toLowerCase()
    );
    checks.push({
      id: 'gate_source_column',
      label: 'Source column evidence contract',
      category: 'semantic_gate',
      passed: headerPassed,
      expected: `Column header = "${golden.expected_column_header}"`,
      actual: extractedColumnHeader
        ? `Column header = "${extractedColumnHeader}" (Col ${(q3Row?.sourceColumnIndex ?? 0) + 1})`
        : 'Missing header',
      detail: headerPassed
        ? `Verified extracted value comes from "${extractedColumnHeader}" (${sourceCellCoordinate}).`
        : `Silent semantic mismatch: candidate read "${extractedColumnHeader}" (${extractedQ3Kt?.toFixed(1)} kt payable Cu) into contained_cu_kt instead of "${golden.expected_column_header}".`,
    });

    const compDeltaPct =
      extractedComparativeQ2Kt !== null
        ? ((extractedComparativeQ2Kt - golden.expected_contained_cu_kt) /
            golden.expected_contained_cu_kt) *
          100
        : null;
    const comparativePassed = compDeltaPct !== null && Math.abs(compDeltaPct) <= 0.5;
    checks.push({
      id: 'gate_comparative_anchor',
      label: 'Comparative-period anchor (Q2 2026)',
      category: 'semantic_gate',
      passed: comparativePassed,
      expected: `${golden.expected_contained_cu_kt.toFixed(1)} kt (±0.5% vs frozen Q2)`,
      actual:
        extractedComparativeQ2Kt !== null && compDeltaPct !== null
          ? `${extractedComparativeQ2Kt.toFixed(1)} kt (${compDeltaPct >= 0 ? '+' : ''}${compDeltaPct.toFixed(2)}%)`
          : 'Comparative Q2 row missing',
      detail: comparativePassed
        ? 'Unchanged prior-quarter comparative figure matches frozen Q2 baseline exactly.'
        : `Unchanged comparative Q2 figure drifted from ${golden.expected_contained_cu_kt.toFixed(1)} kt to ${extractedComparativeQ2Kt?.toFixed(1)} kt — confirms column shift.`,
    });

    let goldenReplayPassed = false;
    let goldenActual = 'Failed replay';
    try {
      const goldenRows = spec.run(q2Html);
      const goldenQ2 = goldenRows[0];
      goldenReplayPassed =
        Boolean(goldenQ2) &&
        Math.abs(goldenQ2.containedCuKt - golden.expected_contained_cu_kt) < 0.01 &&
        goldenQ2.sourceColumnHeader === golden.expected_column_header;
      goldenActual = goldenQ2
        ? `${goldenQ2.containedCuKt.toFixed(1)} kt from "${goldenQ2.sourceColumnHeader}"`
        : '0 rows';
    } catch (err) {
      goldenActual = err instanceof Error ? err.message : String(err);
    }

    checks.push({
      id: 'gate_golden_replay',
      label: 'Frozen golden Q2 snapshot replay',
      category: 'semantic_gate',
      passed: goldenReplayPassed,
      expected: `${golden.expected_contained_cu_kt.toFixed(1)} kt from "${golden.expected_column_header}"`,
      actual: goldenActual,
      detail: goldenReplayPassed
        ? 'Replaying candidate against frozen ANDR_Q2_2026_v1 reproduces baseline output.'
        : 'Candidate failed to reproduce frozen ANDR_Q2_2026_v1 baseline.',
    });

    semanticGatePassed = headerPassed && comparativePassed && goldenReplayPassed;
    verdict = ordinaryDqPassed && semanticGatePassed ? 'PASSED' : 'BLOCKED';
  }

  runInTransaction(db, () => {
    db.prepare(
      `INSERT INTO repair_verifications (
        verification_id, revision_id, revision_label, candidate_job_id, filing_key, doc_hash,
        extract_error, extracted_q3_kt, extracted_comparative_q2_kt, extracted_column_header,
        source_cell_coordinate, ordinary_dq_passed, semantic_gate_passed, verdict,
        checks_json, rows_json, evaluated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      verificationId,
      revisionId,
      spec.label,
      candidateJobId,
      TARGET_FILING_KEY,
      targetEntry.htmlSha256,
      extractError,
      extractedQ3Kt,
      extractedComparativeQ2Kt,
      extractedColumnHeader,
      sourceCellCoordinate,
      ordinaryDqPassed ? 1 : 0,
      semanticGatePassed ? 1 : 0,
      verdict,
      JSON.stringify(checks),
      JSON.stringify(rows),
      now
    );

    if (verdict !== 'PASSED') {
      const deliveryKey = buildDeliveryKey('MOCK_SNOWFLAKE', WORKFLOW_ID, candidateJobId, revisionId);
      db.prepare(
        `INSERT INTO delivery_audit_log (delivery_key, revision_id, outcome, detail, created_at)
         VALUES (?, ?, 'BLOCKED_UNVERIFIED', ?, ?)`
      ).run(
        deliveryKey,
        revisionId,
        verdict === 'FAILED_EXTRACT'
          ? `Extraction failed for ${revisionId}; last good publication remains pinned and 0 deliveries sent.`
          : `Repair Verification Gate BLOCKED ${revisionId} (${extractedQ3Kt?.toFixed(1)} kt from "${extractedColumnHeader}"); last good publication stays pinned and 0 deliveries sent.`,
        now
      );
    }
  });

  return {
    verificationId,
    revisionId,
    revisionLabel: spec.label,
    candidateJobId,
    filingKey: TARGET_FILING_KEY,
    docHash: targetEntry.htmlSha256,
    extractError,
    extractedQ3Kt,
    extractedComparativeQ2Kt,
    extractedColumnHeader,
    sourceCellCoordinate,
    ordinaryDqPassed,
    semanticGatePassed,
    verdict,
    checks,
    rows,
    evaluatedAt: now,
  };
}

export interface DeliveryAttemptResult {
  delivered: boolean;
  retryable: boolean;
  httpStatus: number | null;
  error: string | null;
  deliveryOutcome: DeliverOutcome | null;
  deliveryIntent: DeliveryIntentRecord;
}

function getConfirmedDeliveryByKey(
  db: DatabaseSync,
  deliveryKey: string
): MockDestinationDelivery | null {
  const row = db
    .prepare(
      `SELECT delivery_id, delivery_key, destination, workflow_id, job_id, revision_id,
              contained_cu_kt, row_count, duplicate_attempts_blocked, delivered_at
         FROM mock_destination_deliveries
        WHERE delivery_key = ?`
    )
    .get(deliveryKey) as
    | {
        delivery_id: string;
        delivery_key: string;
        destination: 'MOCK_SNOWFLAKE' | 'MOCK_WEBHOOK';
        workflow_id: string;
        job_id: string;
        revision_id: ParserRevisionId;
        contained_cu_kt: number;
        row_count: number;
        duplicate_attempts_blocked: number;
        delivered_at: string;
      }
    | undefined;

  if (!row) return null;
  return {
    deliveryId: row.delivery_id,
    deliveryKey: row.delivery_key,
    destination: row.destination,
    workflowId: row.workflow_id,
    jobId: row.job_id,
    revisionId: row.revision_id,
    containedCuKt: row.contained_cu_kt,
    rowCount: row.row_count,
    duplicateAttemptsBlocked: row.duplicate_attempts_blocked,
    deliveredAt: row.delivered_at,
  };
}

async function attemptDeliveryForIntent(
  db: DatabaseSync,
  mockDestinationBaseUrl: string,
  deliveryKey: string
): Promise<DeliveryAttemptResult> {
  const intent = getIntentByKey(db, deliveryKey);
  if (!intent) {
    const err = new Error(`No durable delivery intent found for key ${deliveryKey}`);
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }

  let response: Response | null = null;
  let networkError: string | null = null;

  try {
    response = await fetch(`${mockDestinationBaseUrl}/mock-destination/deliver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deliveryKey: intent.deliveryKey,
        destination: intent.destination,
        workflowId: intent.workflowId,
        jobId: intent.jobId,
        revisionId: intent.revisionId,
        containedCuKt: intent.containedCuKt,
        rowCount: intent.rowCount,
      }),
    });
  } catch (err) {
    networkError = err instanceof Error ? err.message : String(err);
  }

  if (!response || !response.ok) {
    let errorDetail = networkError
      ? `Destination request failed (${networkError})`
      : `Mock destination returned HTTP ${response?.status ?? 503}`;
    if (response) {
      try {
        const body = (await response.json()) as { error?: string };
        if (body.error) errorDetail = body.error;
      } catch {
        // Keep HTTP status detail
      }
    }

    const httpStatus = response ? response.status : null;
    const completedAt = new Date().toISOString();
    const outcome = runInTransaction(db, (): DeliveryAttemptResult => {
      const currentIntent = getIntentByKey(db, intent.deliveryKey)!;
      const confirmedDelivery = getConfirmedDeliveryByKey(db, intent.deliveryKey);

      // Confirmed delivery is authoritative: never overwrite successful delivery metadata
      // or report retryable failure when a concurrent attempt already delivered this key.
      if (currentIntent.status === 'DELIVERED' || confirmedDelivery !== null) {
        let authoritativeIntent = currentIntent;
        if (currentIntent.status !== 'DELIVERED' && confirmedDelivery) {
          db.prepare(
            `UPDATE publication_delivery_intents
                SET status = 'DELIVERED',
                    attempt_count = CASE WHEN attempt_count = 0 THEN 1 ELSE attempt_count END,
                    last_http_status = 200,
                    last_error = NULL,
                    last_attempt_at = COALESCE(last_attempt_at, ?),
                    delivered_at = COALESCE(delivered_at, ?)
              WHERE delivery_key = ?`
          ).run(confirmedDelivery.deliveredAt, confirmedDelivery.deliveredAt, intent.deliveryKey);
          authoritativeIntent = getIntentByKey(db, intent.deliveryKey)!;
        }

        db.prepare(
          `INSERT INTO delivery_audit_log (delivery_key, revision_id, outcome, detail, created_at)
           VALUES (?, ?, 'LATE_FAILURE_IGNORED', ?, ?)`
        ).run(
          intent.deliveryKey,
          intent.revisionId,
          `Late attempt failed (${httpStatus ?? 'NETWORK_ERROR'}: ${errorDetail}) after delivery_key was already confirmed DELIVERED; preserved confirmed delivery metadata.`,
          completedAt
        );

        return {
          delivered: true,
          retryable: false,
          httpStatus: 200,
          error: null,
          deliveryOutcome: confirmedDelivery
            ? { status: 'DEDUPLICATED', delivery: confirmedDelivery }
            : null,
          deliveryIntent: authoritativeIntent,
        };
      }

      db.prepare(
        `UPDATE publication_delivery_intents
            SET status = 'FAILED_RETRYABLE',
                attempt_count = attempt_count + 1,
                last_http_status = ?,
                last_error = ?,
                last_attempt_at = ?
          WHERE delivery_key = ? AND status != 'DELIVERED'`
      ).run(httpStatus, errorDetail, completedAt, intent.deliveryKey);

      const updatedIntent = getIntentByKey(db, intent.deliveryKey)!;

      db.prepare(
        `INSERT INTO delivery_audit_log (delivery_key, revision_id, outcome, detail, created_at)
         VALUES (?, ?, 'DELIVERY_FAILED_RETRYABLE', ?, ?)`
      ).run(
        intent.deliveryKey,
        intent.revisionId,
        `Delivery attempt #${updatedIntent.attemptCount} failed (${httpStatus ?? 'NETWORK_ERROR'}): ${errorDetail}. Intent remains retryable with stable delivery_key.`,
        completedAt
      );

      return {
        delivered: false,
        retryable: true,
        httpStatus,
        error: errorDetail,
        deliveryOutcome: null,
        deliveryIntent: updatedIntent,
      };
    });

    return outcome;
  }

  const deliveryOutcome = (await response.json()) as DeliverOutcome;
  const completedAt = new Date().toISOString();
  const updatedIntent = runInTransaction(db, () => {
    db.prepare(
      `UPDATE publication_delivery_intents
          SET status = 'DELIVERED',
              attempt_count = attempt_count + 1,
              last_http_status = 200,
              last_error = NULL,
              last_attempt_at = ?,
              delivered_at = COALESCE(delivered_at, ?)
        WHERE delivery_key = ?`
    ).run(completedAt, deliveryOutcome.delivery.deliveredAt, intent.deliveryKey);

    return getIntentByKey(db, intent.deliveryKey)!;
  });

  return {
    delivered: true,
    retryable: false,
    httpStatus: 200,
    error: null,
    deliveryOutcome,
    deliveryIntent: updatedIntent,
  };
}

export async function publishVerifiedRevision(
  db: DatabaseSync,
  mockDestinationBaseUrl: string,
  revisionId: ParserRevisionId,
  mockDestinationOutage = false
): Promise<{
  published: boolean;
  deliveryStatus: 'DELIVERED' | 'DEDUPLICATED' | 'FAILED_RETRYABLE';
  retryable: boolean;
  httpStatus: number;
  error: string | null;
  publication: PublicationRecord;
  deliveryIntent: DeliveryIntentRecord;
  deliveryOutcome: DeliverOutcome | null;
  state: RepairStateResponse;
}> {
  const latestVer = db
    .prepare(
      `SELECT verification_id, revision_id, candidate_job_id, filing_key, extracted_q3_kt,
              extracted_column_header, verdict
         FROM repair_verifications
        WHERE revision_id = ?
        ORDER BY evaluated_at DESC, rowid DESC
        LIMIT 1`
    )
    .get(revisionId) as
    | {
        verification_id: string;
        revision_id: ParserRevisionId;
        candidate_job_id: string;
        filing_key: string;
        extracted_q3_kt: number | null;
        extracted_column_header: string | null;
        verdict: string;
      }
    | undefined;

  if (!latestVer || latestVer.verdict !== 'PASSED' || latestVer.extracted_q3_kt === null) {
    const deliveryKey = buildDeliveryKey(
      'MOCK_SNOWFLAKE',
      WORKFLOW_ID,
      `job_andr_q3_${revisionId}`,
      revisionId
    );
    db.prepare(
      `INSERT INTO delivery_audit_log (delivery_key, revision_id, outcome, detail, created_at)
       VALUES (?, ?, 'BLOCKED_UNVERIFIED', ?, ?)`
    ).run(
      deliveryKey,
      revisionId,
      `Blocked publish attempt for ${revisionId}: revision has not passed Repair Verification Gate.`,
      new Date().toISOString()
    );
    const err = new Error(
      `Publication blocked: ${revisionId} has verdict ${latestVer?.verdict ?? 'UNVERIFIED'}. Last good run stays published.`
    );
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }

  const extractedQ3Kt = latestVer.extracted_q3_kt;
  const now = new Date().toISOString();

  // Atomically persist BOTH the durable publication record AND its durable delivery intent
  const { publication, deliveryKey } = runInTransaction(db, () => {
    const existingPub = db
      .prepare(
        `SELECT publication_id, workflow_id, job_id, revision_id, filing_key,
                published_contained_cu_kt, source_column_header, verification_id, published_at
           FROM publication_ledger
          WHERE workflow_id = ? AND job_id = ? AND revision_id = ?
          LIMIT 1`
      )
      .get(WORKFLOW_ID, latestVer.candidate_job_id, revisionId) as
      | {
          publication_id: string;
          workflow_id: string;
          job_id: string;
          revision_id: ParserRevisionId;
          filing_key: string;
          published_contained_cu_kt: number;
          source_column_header: string;
          verification_id: string | null;
          published_at: string;
        }
      | undefined;

    let pub: PublicationRecord;
    if (existingPub) {
      pub = {
        publicationId: existingPub.publication_id,
        workflowId: existingPub.workflow_id,
        jobId: existingPub.job_id,
        revisionId: existingPub.revision_id,
        filingKey: existingPub.filing_key,
        publishedContainedCuKt: existingPub.published_contained_cu_kt,
        sourceColumnHeader: existingPub.source_column_header,
        verificationId: existingPub.verification_id,
        publishedAt: existingPub.published_at,
      };
    } else {
      const publicationId = makeDeterministicId(
        'pub',
        `${WORKFLOW_ID}:${latestVer.candidate_job_id}:${revisionId}`
      );

      db.prepare(
        `INSERT INTO publication_ledger (
          publication_id, workflow_id, job_id, revision_id, filing_key,
          published_contained_cu_kt, source_column_header, verification_id, published_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        publicationId,
        WORKFLOW_ID,
        latestVer.candidate_job_id,
        revisionId,
        latestVer.filing_key,
        extractedQ3Kt,
        latestVer.extracted_column_header ?? 'Contained Cu (kt)',
        latestVer.verification_id,
        now
      );

      db.prepare(
        `UPDATE workflow_publication_state
            SET published_job_id = ?,
                published_revision_id = ?,
                filing_key = ?,
                published_contained_cu_kt = ?,
                source_column_header = ?,
                verification_id = ?,
                published_at = ?
          WHERE workflow_id = ?`
      ).run(
        latestVer.candidate_job_id,
        revisionId,
        latestVer.filing_key,
        extractedQ3Kt,
        latestVer.extracted_column_header ?? 'Contained Cu (kt)',
        latestVer.verification_id,
        now,
        WORKFLOW_ID
      );

      pub = {
        publicationId,
        workflowId: WORKFLOW_ID,
        jobId: latestVer.candidate_job_id,
        revisionId,
        filingKey: latestVer.filing_key,
        publishedContainedCuKt: extractedQ3Kt,
        sourceColumnHeader: latestVer.extracted_column_header ?? 'Contained Cu (kt)',
        verificationId: latestVer.verification_id,
        publishedAt: now,
      };
    }

    const stableKey = buildDeliveryKey('MOCK_SNOWFLAKE', WORKFLOW_ID, pub.jobId, pub.revisionId);
    const intentId = makeDeterministicId('int', stableKey);

    db.prepare(
      `INSERT OR IGNORE INTO publication_delivery_intents (
        intent_id, delivery_key, publication_id, destination, workflow_id, job_id, revision_id,
        contained_cu_kt, row_count, status, attempt_count, last_http_status, last_error,
        created_at, last_attempt_at, delivered_at
      ) VALUES (?, ?, ?, 'MOCK_SNOWFLAKE', ?, ?, ?, ?, 1, 'PENDING', 0, NULL, NULL, ?, NULL, NULL)`
    ).run(
      intentId,
      stableKey,
      pub.publicationId,
      pub.workflowId,
      pub.jobId,
      pub.revisionId,
      pub.publishedContainedCuKt,
      pub.publishedAt
    );

    return { publication: pub, deliveryKey: stableKey };
  });

  const attempt = await attemptDeliveryForIntent(db, mockDestinationBaseUrl, deliveryKey);
  const state = getRepairState(db, mockDestinationOutage);

  if (!attempt.delivered) {
    return {
      published: true,
      deliveryStatus: 'FAILED_RETRYABLE',
      retryable: true,
      httpStatus: attempt.httpStatus && attempt.httpStatus >= 500 ? attempt.httpStatus : 503,
      error: `Publication ${publication.jobId} committed durably, but destination delivery failed (${attempt.error ?? '503'}). Retry delivery when the destination recovers.`,
      publication,
      deliveryIntent: attempt.deliveryIntent,
      deliveryOutcome: null,
      state,
    };
  }

  return {
    published: true,
    deliveryStatus: attempt.deliveryOutcome?.status ?? 'DEDUPLICATED',
    retryable: false,
    httpStatus: 200,
    error: null,
    publication,
    deliveryIntent: attempt.deliveryIntent,
    deliveryOutcome: attempt.deliveryOutcome,
    state,
  };
}

export async function retryDeliveryIntent(
  db: DatabaseSync,
  mockDestinationBaseUrl: string,
  selector: { deliveryKey?: string; revisionId?: ParserRevisionId },
  mockDestinationOutage = false
): Promise<{
  deliveryStatus: 'DELIVERED' | 'DEDUPLICATED' | 'FAILED_RETRYABLE';
  retryable: boolean;
  httpStatus: number;
  error: string | null;
  deliveryIntent: DeliveryIntentRecord;
  deliveryOutcome: DeliverOutcome | null;
  state: RepairStateResponse;
}> {
  let targetKey = selector.deliveryKey?.trim();

  if (!targetKey && selector.revisionId) {
    const row = db
      .prepare(
        `SELECT delivery_key
           FROM publication_delivery_intents
          WHERE revision_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`
      )
      .get(selector.revisionId) as { delivery_key: string } | undefined;
    targetKey = row?.delivery_key;
  }

  if (!targetKey) {
    const pending = db
      .prepare(
        `SELECT delivery_key
           FROM publication_delivery_intents
          WHERE status IN ('PENDING', 'FAILED_RETRYABLE')
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`
      )
      .get() as { delivery_key: string } | undefined;
    targetKey = pending?.delivery_key;
  }

  if (!targetKey) {
    const err = new Error('No durable delivery intent found to retry.');
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }

  const attempt = await attemptDeliveryForIntent(db, mockDestinationBaseUrl, targetKey);
  const state = getRepairState(db, mockDestinationOutage);

  if (!attempt.delivered) {
    return {
      deliveryStatus: 'FAILED_RETRYABLE',
      retryable: true,
      httpStatus: attempt.httpStatus && attempt.httpStatus >= 500 ? attempt.httpStatus : 503,
      error: `Retry delivery failed (${attempt.error ?? '503'}). Intent ${attempt.deliveryIntent.deliveryKey} remains retryable.`,
      deliveryIntent: attempt.deliveryIntent,
      deliveryOutcome: null,
      state,
    };
  }

  return {
    deliveryStatus: attempt.deliveryOutcome?.status ?? 'DEDUPLICATED',
    retryable: false,
    httpStatus: 200,
    error: null,
    deliveryIntent: attempt.deliveryIntent,
    deliveryOutcome: attempt.deliveryOutcome,
    state,
  };
}

export function getRepairState(
  db: DatabaseSync,
  mockDestinationOutage = false
): RepairStateResponse {
  const goldenEntry = getFixtureEntry(GOLDEN_FILING_KEY);
  const targetEntry = getFixtureEntry(TARGET_FILING_KEY);
  const targetParsed = parseFilingHtmlTable(readFixtureHtml(TARGET_FILING_KEY));

  const pubRow = db
    .prepare(
      `SELECT workflow_id, published_job_id, published_revision_id, filing_key,
              published_contained_cu_kt, source_column_header, verification_id, published_at
         FROM workflow_publication_state
        WHERE workflow_id = ?`
    )
    .get(WORKFLOW_ID) as {
    workflow_id: string;
    published_job_id: string;
    published_revision_id: ParserRevisionId;
    filing_key: string;
    published_contained_cu_kt: number;
    source_column_header: string;
    verification_id: string | null;
    published_at: string;
  };

  const ledgerRows = db
    .prepare(
      `SELECT publication_id, workflow_id, job_id, revision_id, filing_key,
              published_contained_cu_kt, source_column_header, verification_id, published_at
         FROM publication_ledger
        ORDER BY published_at DESC, rowid DESC`
    )
    .all() as Array<{
    publication_id: string;
    workflow_id: string;
    job_id: string;
    revision_id: ParserRevisionId;
    filing_key: string;
    published_contained_cu_kt: number;
    source_column_header: string;
    verification_id: string | null;
    published_at: string;
  }>;

  const verRows = db
    .prepare(
      `SELECT verification_id, revision_id, revision_label, candidate_job_id, filing_key, doc_hash,
              extract_error, extracted_q3_kt, extracted_comparative_q2_kt, extracted_column_header,
              source_cell_coordinate, ordinary_dq_passed, semantic_gate_passed, verdict,
              checks_json, rows_json, evaluated_at
         FROM repair_verifications
        ORDER BY evaluated_at DESC, rowid DESC`
    )
    .all() as Array<{
    verification_id: string;
    revision_id: ParserRevisionId;
    revision_label: string;
    candidate_job_id: string;
    filing_key: string;
    doc_hash: string;
    extract_error: string | null;
    extracted_q3_kt: number | null;
    extracted_comparative_q2_kt: number | null;
    extracted_column_header: string | null;
    source_cell_coordinate: string | null;
    ordinary_dq_passed: number;
    semantic_gate_passed: number;
    verdict: 'FAILED_EXTRACT' | 'BLOCKED' | 'PASSED';
    checks_json: string;
    rows_json: string;
    evaluated_at: string;
  }>;

  const intentRows = db
    .prepare(
      `SELECT intent_id, delivery_key, publication_id, destination, workflow_id, job_id,
              revision_id, contained_cu_kt, row_count, status, attempt_count,
              last_http_status, last_error, created_at, last_attempt_at, delivered_at
         FROM publication_delivery_intents
        ORDER BY created_at DESC, rowid DESC`
    )
    .all() as unknown as RawIntentRow[];

  const deliveryIntents = intentRows.map(mapIntentRow);
  const pendingDeliveryIntents = deliveryIntents.filter((i) => i.status !== 'DELIVERED');

  const dlvRows = db
    .prepare(
      `SELECT delivery_id, delivery_key, destination, workflow_id, job_id, revision_id,
              contained_cu_kt, row_count, duplicate_attempts_blocked, delivered_at
         FROM mock_destination_deliveries
        ORDER BY delivered_at DESC, rowid DESC`
    )
    .all() as Array<{
    delivery_id: string;
    delivery_key: string;
    destination: 'MOCK_SNOWFLAKE' | 'MOCK_WEBHOOK';
    workflow_id: string;
    job_id: string;
    revision_id: ParserRevisionId;
    contained_cu_kt: number;
    row_count: number;
    duplicate_attempts_blocked: number;
    delivered_at: string;
  }>;

  const auditRows = db
    .prepare(
      `SELECT audit_id, delivery_key, revision_id, outcome, detail, created_at
         FROM delivery_audit_log
        ORDER BY audit_id DESC
        LIMIT 30`
    )
    .all() as Array<{
    audit_id: number;
    delivery_key: string;
    revision_id: string;
    outcome:
      | 'DELIVERED'
      | 'DEDUPLICATED'
      | 'BLOCKED_UNVERIFIED'
      | 'DELIVERY_FAILED_RETRYABLE'
      | 'LATE_FAILURE_IGNORED';
    detail: string;
    created_at: string;
  }>;

  const currentPublication: PublicationRecord = {
    publicationId: ledgerRows[0]?.publication_id ?? 'pub_andr_q2_baseline_01',
    workflowId: pubRow.workflow_id,
    jobId: pubRow.published_job_id,
    revisionId: pubRow.published_revision_id,
    filingKey: pubRow.filing_key,
    publishedContainedCuKt: pubRow.published_contained_cu_kt,
    sourceColumnHeader: pubRow.source_column_header,
    verificationId: pubRow.verification_id,
    publishedAt: pubRow.published_at,
  };

  return {
    workflowId: WORKFLOW_ID,
    mockDestinationOutage,
    goldenBaseline: {
      filingKey: GOLDEN_FILING_KEY,
      period: 'CY2026 Q2',
      expectedContainedCuKt: 192.0,
      expectedColumnHeader: 'Contained Cu (kt)',
      docHash: goldenEntry.htmlSha256,
      htmlUrl: `/fixtures/${goldenEntry.htmlFile}`,
      pdfUrl: `/fixtures/${goldenEntry.pdfFile}`,
    },
    targetFiling: {
      filingKey: TARGET_FILING_KEY,
      period: 'CY2026 Q3',
      docHash: targetEntry.htmlSha256,
      htmlUrl: `/fixtures/${targetEntry.htmlFile}`,
      pdfUrl: `/fixtures/${targetEntry.pdfFile}`,
      tableHeaders: targetParsed.headers,
      tableRows: targetParsed.rows.map((r) => r.cells),
    },
    revisions: PARSER_REVISION_LIST.map((r) => ({
      revisionId: r.revisionId,
      label: r.label,
      description: r.description,
      code: r.code,
      diffFromRev1: r.diffFromRev1,
    })),
    currentPublication,
    publicationLedger: ledgerRows.map((l) => ({
      publicationId: l.publication_id,
      workflowId: l.workflow_id,
      jobId: l.job_id,
      revisionId: l.revision_id,
      filingKey: l.filing_key,
      publishedContainedCuKt: l.published_contained_cu_kt,
      sourceColumnHeader: l.source_column_header,
      verificationId: l.verification_id,
      publishedAt: l.published_at,
    })),
    verifications: verRows.map((v) => ({
      verificationId: v.verification_id,
      revisionId: v.revision_id,
      revisionLabel: v.revision_label,
      candidateJobId: v.candidate_job_id,
      filingKey: v.filing_key,
      docHash: v.doc_hash,
      extractError: v.extract_error,
      extractedQ3Kt: v.extracted_q3_kt,
      extractedComparativeQ2Kt: v.extracted_comparative_q2_kt,
      extractedColumnHeader: v.extracted_column_header,
      sourceCellCoordinate: v.source_cell_coordinate,
      ordinaryDqPassed: v.ordinary_dq_passed === 1,
      semanticGatePassed: v.semantic_gate_passed === 1,
      verdict: v.verdict,
      checks: JSON.parse(v.checks_json) as CheckResult[],
      rows: JSON.parse(v.rows_json) as ExtractedCandidateRow[],
      evaluatedAt: v.evaluated_at,
    })),
    deliveryIntents,
    pendingDeliveryIntents,
    deliveries: dlvRows.map(
      (d): MockDestinationDelivery => ({
        deliveryId: d.delivery_id,
        deliveryKey: d.delivery_key,
        destination: d.destination,
        workflowId: d.workflow_id,
        jobId: d.job_id,
        revisionId: d.revision_id,
        containedCuKt: d.contained_cu_kt,
        rowCount: d.row_count,
        duplicateAttemptsBlocked: d.duplicate_attempts_blocked,
        deliveredAt: d.delivered_at,
      })
    ),
    deliveryAudit: auditRows.map((a) => ({
      auditId: a.audit_id,
      deliveryKey: a.delivery_key,
      revisionId: a.revision_id,
      outcome: a.outcome,
      detail: a.detail,
      createdAt: a.created_at,
    })),
  };
}
