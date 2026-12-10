import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getFixturesDir, loadFixtureManifest } from '../src/server/db.js';
import { startWorkbenchServer, type RunningWorkbench } from '../src/server/index.js';
import type {
  DeliveryIntentRecord,
  ReconciliationEvaluation,
  ReconciliationStateResponse,
  RepairStateResponse,
  RepairVerificationRecord,
  SavedSnapshotRecord,
  TriggersStateResponse,
} from '../src/shared/types.js';

describe('Kadoa-Inspired Mining Data Workbench (Cordillera fixture)', () => {
  let tmpDir: string;
  let wb: RunningWorkbench;

  async function apiJson<T>(
    urlPath: string,
    init?: RequestInit,
    baseUrl = wb.baseUrl
  ): Promise<{ status: number; body: T }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
      ...init,
    });
    const body = (await res.json()) as T;
    return { status: res.status, body };
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadoa-workbench-test-'));
    const dbPath = path.join(tmpDir, 'workbench.db');
    const archiveDir = path.join(tmpDir, 'archives');
    wb = await startWorkbenchServer({ port: 0, dbPath, archiveDir });
  }, 20_000);

  afterAll(async () => {
    if (wb) {
      await wb.close();
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves deterministic synthetic HTML and valid PDF 1.4 Cordillera fixtures matching manifest hashes', async () => {
    const manifest = loadFixtureManifest();
    const fixturesDir = getFixturesDir();
    expect(manifest.asset.assetId).toBe('MINE_CL_CORDILLERA');
    expect(manifest.issuers).toHaveLength(2);
    expect(manifest.filings).toHaveLength(4);

    for (const f of manifest.filings) {
      const htmlBuf = fs.readFileSync(path.join(fixturesDir, f.htmlFile));
      const pdfBuf = fs.readFileSync(path.join(fixturesDir, f.pdfFile));
      expect(crypto.createHash('sha256').update(htmlBuf).digest('hex')).toBe(f.htmlSha256);
      expect(crypto.createHash('sha256').update(pdfBuf).digest('hex')).toBe(f.pdfSha256);
      expect(pdfBuf.subarray(0, 8).toString('utf8')).toBe('%PDF-1.4');
      expect(pdfBuf.toString('utf8')).toContain('%%EOF');

      const irRes = await fetch(`${wb.irBaseUrl}/ir/filings/${f.key}.pdf`);
      expect(irRes.status).toBe(200);
      expect(irRes.headers.get('content-type')).toContain('application/pdf');
    }
  });

  it('Demo 1A: isolates baseline skip-on-busy from durable outbox, survives real OS worker restart while queued, and deduplicates replays', async () => {
    const baseline = await apiJson<TriggersStateResponse>('/api/triggers/baseline-burst', {
      method: 'POST',
    });
    expect(baseline.status).toBe(200);
    expect(baseline.body.lanes.baseline_skip.summary.publishedCount).toBe(2);
    expect(baseline.body.lanes.baseline_skip.summary.skippedCount).toBe(1);
    expect(baseline.body.lanes.baseline_skip.summary.committedResultsCount).toBe(1);
    expect(
      baseline.body.lanes.baseline_skip.triggers.find((t) => t.filingId === 'PMET_Q3_2026')?.status
    ).toBe('SKIPPED_TARGET_BUSY');

    const durableQueued = await apiJson<TriggersStateResponse>('/api/triggers/durable-burst', {
      method: 'POST',
    });
    expect(durableQueued.status).toBe(200);

    expect(durableQueued.body.lanes.baseline_skip.summary.skippedCount).toBe(1);
    expect(durableQueued.body.lanes.baseline_skip.summary.committedResultsCount).toBe(1);

    const durableLaneBeforeRestart = durableQueued.body.lanes.durable_outbox;
    expect(durableLaneBeforeRestart.summary.completedCount).toBe(1);
    expect(durableLaneBeforeRestart.summary.queuedCount).toBe(1);
    expect(durableLaneBeforeRestart.summary.committedResultsCount).toBe(1);

    const queuedTrigger = durableLaneBeforeRestart.triggers.find(
      (t) => t.filingId === 'PMET_Q3_2026'
    );
    expect(queuedTrigger?.status).toBe('QUEUED');
    expect(queuedTrigger?.docRevision).toBe('v1');

    const pmetArchive = durableQueued.body.archives.find(
      (a) => a.archiveId === queuedTrigger?.archiveId
    );
    expect(pmetArchive).toBeDefined();
    const archivedBytes = fs.readFileSync(pmetArchive!.storagePath);
    expect(crypto.createHash('sha256').update(archivedBytes).digest('hex')).toBe(
      queuedTrigger!.docHash
    );

    const workerBeforeRestart = durableQueued.body.activeWorker;
    expect(workerBeforeRestart).not.toBeNull();
    const filing1Pid = durableLaneBeforeRestart.results[0].workerPid;

    const afterRestart = await apiJson<TriggersStateResponse>('/api/triggers/restart-worker', {
      method: 'POST',
    });
    expect(afterRestart.status).toBe(200);
    const workerAfterRestart = afterRestart.body.activeWorker;
    expect(workerAfterRestart).not.toBeNull();
    expect(workerAfterRestart!.pid).not.toBe(workerBeforeRestart!.pid);
    expect(workerAfterRestart!.workerInstanceId).not.toBe(workerBeforeRestart!.workerInstanceId);

    const durableLaneAfter = afterRestart.body.lanes.durable_outbox;
    expect(durableLaneAfter.summary.queuedCount).toBe(0);
    expect(durableLaneAfter.summary.completedCount).toBe(2);
    expect(durableLaneAfter.summary.committedResultsCount).toBe(2);
    expect(durableLaneAfter.summary.uniqueFilingRevisionsCount).toBe(2);

    const pmetResult = durableLaneAfter.results.find((r) => r.filingId === 'PMET_Q3_2026');
    expect(pmetResult).toBeDefined();
    expect(pmetResult!.extractedKt).toBe(74.0);
    expect(pmetResult!.hashVerified).toBe(true);
    expect(pmetResult!.workerPid).toBe(workerAfterRestart!.pid);
    expect(pmetResult!.workerPid).not.toBe(filing1Pid);

    const replay1 = await apiJson<{ deduplicated: boolean; state: TriggersStateResponse }>(
      '/api/triggers/replay',
      {
        method: 'POST',
        body: JSON.stringify({ lane: 'durable_outbox', filingKey: 'PMET_Q3_2026_v1' }),
      }
    );
    const replay2 = await apiJson<{ deduplicated: boolean; state: TriggersStateResponse }>(
      '/api/triggers/replay',
      {
        method: 'POST',
        body: JSON.stringify({ lane: 'durable_outbox', filingKey: 'PMET_Q3_2026_v1' }),
      }
    );
    expect(replay1.body.deduplicated).toBe(true);
    expect(replay2.body.deduplicated).toBe(true);
    expect(replay2.body.state.lanes.durable_outbox.summary.committedResultsCount).toBe(2);
    expect(replay2.body.state.lanes.durable_outbox.summary.deduplicatedReplays).toBe(2);
  }, 20_000);

  it('Demo 1B: recovers cleanly when a worker stops after claiming a job and produces 1 committed extraction even if re-attempted', async () => {
    const res = await apiJson<{
      crashedWorkerId: string;
      crashedWorkerPid: number;
      recoveryWorkerId: string;
      recoveryWorkerPid: number;
      rowsAfterCrashBeforeRecovery: number;
      rowsAfterRecoveryAndReattempt: number;
      state: TriggersStateResponse;
    }>('/api/triggers/midclaim-crash', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(res.body.crashedWorkerPid).not.toBe(res.body.recoveryWorkerPid);
    expect(res.body.crashedWorkerId).not.toBe(res.body.recoveryWorkerId);
    expect(res.body.rowsAfterCrashBeforeRecovery).toBe(0);
    expect(res.body.rowsAfterRecoveryAndReattempt).toBe(1);

    const lane = res.body.state.lanes.midclaim_recovery;
    expect(lane.triggers).toHaveLength(2);
    expect(lane.summary.committedResultsCount).toBe(1);
    expect(lane.results[0].extractedKt).toBe(74.0);
    expect(lane.results[0].attemptNumber).toBe(2);
    expect(lane.results[0].workerPid).toBe(res.body.recoveryWorkerPid);

    const crashedRecord = res.body.state.workerHistory.find(
      (w) => w.workerInstanceId === res.body.crashedWorkerId
    );
    expect(crashedRecord?.status).toBe('CRASHED_AFTER_CLAIM');
  }, 20_000);

  it('Demo 2A: runs rev1/rev2/rev3 against real fixtures, blocks rev2 despite green ordinary DQ checks, keeps last good job published, and deduplicates mock destination deliveries', async () => {
    const r1 = await apiJson<{ verification: RepairVerificationRecord; state: RepairStateResponse }>(
      '/api/repair/evaluate',
      { method: 'POST', body: JSON.stringify({ revisionId: 'rev1' }) }
    );
    expect(r1.status).toBe(200);
    expect(r1.body.verification.verdict).toBe('FAILED_EXTRACT');
    expect(r1.body.verification.extractError).toContain('LAYOUT_DRIFT');
    expect(r1.body.state.currentPublication.jobId).toBe('job_andr_q2_baseline_01');

    const r2 = await apiJson<{ verification: RepairVerificationRecord; state: RepairStateResponse }>(
      '/api/repair/evaluate',
      { method: 'POST', body: JSON.stringify({ revisionId: 'rev2' }) }
    );
    expect(r2.status).toBe(200);
    expect(r2.body.verification.ordinaryDqPassed).toBe(true);
    expect(r2.body.verification.semanticGatePassed).toBe(false);
    expect(r2.body.verification.verdict).toBe('BLOCKED');
    expect(r2.body.verification.extractedQ3Kt).toBe(178.0);
    expect(r2.body.verification.extractedComparativeQ2Kt).toBe(171.0);
    expect(r2.body.verification.extractedColumnHeader).toBe('Payable Cu (kt)');
    expect(r2.body.state.currentPublication.jobId).toBe('job_andr_q2_baseline_01');
    expect(r2.body.state.currentPublication.publishedContainedCuKt).toBe(192.0);
    expect(r2.body.state.deliveries.filter((d) => d.revisionId === 'rev2')).toHaveLength(0);

    const blockedPublish = await apiJson<{ error: string; state: RepairStateResponse }>(
      '/api/repair/publish',
      { method: 'POST', body: JSON.stringify({ revisionId: 'rev2' }) }
    );
    expect(blockedPublish.status).toBe(409);
    expect(blockedPublish.body.state.currentPublication.jobId).toBe('job_andr_q2_baseline_01');
    expect(blockedPublish.body.state.deliveries.filter((d) => d.revisionId === 'rev2')).toHaveLength(0);

    const r3 = await apiJson<{ verification: RepairVerificationRecord; state: RepairStateResponse }>(
      '/api/repair/evaluate',
      { method: 'POST', body: JSON.stringify({ revisionId: 'rev3' }) }
    );
    expect(r3.status).toBe(200);
    expect(r3.body.verification.ordinaryDqPassed).toBe(true);
    expect(r3.body.verification.semanticGatePassed).toBe(true);
    expect(r3.body.verification.verdict).toBe('PASSED');
    expect(r3.body.verification.extractedQ3Kt).toBe(200.0);
    expect(r3.body.verification.extractedComparativeQ2Kt).toBe(192.0);
    expect(r3.body.verification.extractedColumnHeader).toBe('Contained Cu (kt)');

    const pub1 = await apiJson<{
      published: boolean;
      deliveryStatus: string;
      deliveryOutcome: { status: string };
      state: RepairStateResponse;
    }>('/api/repair/publish', { method: 'POST', body: JSON.stringify({ revisionId: 'rev3' }) });
    expect(pub1.status).toBe(200);
    expect(pub1.body.published).toBe(true);
    expect(pub1.body.deliveryStatus).toBe('DELIVERED');
    expect(pub1.body.state.currentPublication.revisionId).toBe('rev3');
    expect(pub1.body.state.currentPublication.publishedContainedCuKt).toBe(200.0);
    expect(pub1.body.state.publicationLedger).toHaveLength(2);
    expect(pub1.body.state.pendingDeliveryIntents).toHaveLength(0);
    expect(pub1.body.state.deliveries.filter((d) => d.revisionId === 'rev3')).toHaveLength(1);

    const pub2 = await apiJson<{
      published: boolean;
      deliveryStatus: string;
      state: RepairStateResponse;
    }>('/api/repair/publish', { method: 'POST', body: JSON.stringify({ revisionId: 'rev3' }) });
    expect(pub2.status).toBe(200);
    expect(pub2.body.deliveryStatus).toBe('DEDUPLICATED');
    expect(pub2.body.state.deliveries.filter((d) => d.revisionId === 'rev3')).toHaveLength(1);
    expect(
      pub2.body.state.deliveries.find((d) => d.revisionId === 'rev3')?.duplicateAttemptsBlocked
    ).toBe(1);
  });

  it('Demo 2B: persists delivery intent atomically on 503 outage, surfaces pending status after DB restart, delivers once on retry, and dedupes repeated retry', async () => {
    const outageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadoa-outage-test-'));
    const outageDbPath = path.join(outageDir, 'repair-outage.db');
    const outageArchiveDir = path.join(outageDir, 'archives');

    let server1: RunningWorkbench | null = null;
    let server2: RunningWorkbench | null = null;

    try {
      server1 = await startWorkbenchServer({
        port: 0,
        dbPath: outageDbPath,
        archiveDir: outageArchiveDir,
      });

      // Evaluate blocked rev2 and passing rev3
      await apiJson('/api/repair/evaluate', { method: 'POST', body: JSON.stringify({ revisionId: 'rev2' }) }, server1.baseUrl);
      const evalRev3 = await apiJson<{ verification: RepairVerificationRecord }>(
        '/api/repair/evaluate',
        { method: 'POST', body: JSON.stringify({ revisionId: 'rev3' }) },
        server1.baseUrl
      );
      expect(evalRev3.body.verification.verdict).toBe('PASSED');

      // Inject HTTP 503 outage at the loopback mock destination
      server1.mockDestination.setOutageStatus(503);

      const publishDuringOutage = await apiJson<{
        published: boolean;
        deliveryStatus: string;
        retryable: boolean;
        deliveryIntent: DeliveryIntentRecord;
        state: RepairStateResponse;
      }>(
        '/api/repair/publish',
        { method: 'POST', body: JSON.stringify({ revisionId: 'rev3' }) },
        server1.baseUrl
      );

      expect(publishDuringOutage.status).toBe(503);
      expect(publishDuringOutage.body.published).toBe(true);
      expect(publishDuringOutage.body.deliveryStatus).toBe('FAILED_RETRYABLE');
      expect(publishDuringOutage.body.retryable).toBe(true);
      expect(publishDuringOutage.body.deliveryIntent.status).toBe('FAILED_RETRYABLE');
      expect(publishDuringOutage.body.deliveryIntent.lastHttpStatus).toBe(503);
      expect(publishDuringOutage.body.deliveryIntent.attemptCount).toBe(1);
      expect(publishDuringOutage.body.deliveryIntent.deliveryKey).toBe(
        'MOCK_SNOWFLAKE:wf_andr_cordillera_prod:job_andr_q3_rev3:rev3'
      );

      expect(
        publishDuringOutage.body.state.publicationLedger.filter((p) => p.revisionId === 'rev3')
      ).toHaveLength(1);
      expect(
        publishDuringOutage.body.state.deliveries.filter((d) => d.revisionId === 'rev3')
      ).toHaveLength(0);
      expect(
        publishDuringOutage.body.state.deliveries.filter((d) => d.revisionId === 'rev2')
      ).toHaveLength(0);

      // Restart against the EXACT SAME SQLite DB (destination now healthy at 200 OK)
      await server1.close();
      server1 = null;

      server2 = await startWorkbenchServer({
        port: 0,
        dbPath: outageDbPath,
        archiveDir: outageArchiveDir,
      });

      const afterRestart = await apiJson<RepairStateResponse>(
        '/api/repair/state',
        undefined,
        server2.baseUrl
      );
      expect(afterRestart.status).toBe(200);
      expect(afterRestart.body.currentPublication.revisionId).toBe('rev3');
      expect(afterRestart.body.currentPublication.publishedContainedCuKt).toBe(200.0);
      expect(afterRestart.body.pendingDeliveryIntents).toHaveLength(1);
      expect(afterRestart.body.pendingDeliveryIntents[0].status).toBe('FAILED_RETRYABLE');
      expect(afterRestart.body.pendingDeliveryIntents[0].deliveryKey).toBe(
        'MOCK_SNOWFLAKE:wf_andr_cordillera_prod:job_andr_q3_rev3:rev3'
      );
      expect(afterRestart.body.deliveries.filter((d) => d.revisionId === 'rev3')).toHaveLength(0);
      expect(afterRestart.body.deliveries.filter((d) => d.revisionId === 'rev2')).toHaveLength(0);

      // Retry delivery using stable deliveryKey -> delivers once
      const retry1 = await apiJson<{
        deliveryStatus: string;
        retryable: boolean;
        deliveryIntent: DeliveryIntentRecord;
        state: RepairStateResponse;
      }>(
        '/api/repair/retry-delivery',
        {
          method: 'POST',
          body: JSON.stringify({
            deliveryKey: afterRestart.body.pendingDeliveryIntents[0].deliveryKey,
          }),
        },
        server2.baseUrl
      );
      expect(retry1.status).toBe(200);
      expect(retry1.body.deliveryStatus).toBe('DELIVERED');
      expect(retry1.body.retryable).toBe(false);
      expect(retry1.body.deliveryIntent.status).toBe('DELIVERED');
      expect(retry1.body.deliveryIntent.attemptCount).toBe(2);
      expect(retry1.body.state.pendingDeliveryIntents).toHaveLength(0);
      expect(retry1.body.state.publicationLedger.filter((p) => p.revisionId === 'rev3')).toHaveLength(1);
      expect(retry1.body.state.deliveries.filter((d) => d.revisionId === 'rev3')).toHaveLength(1);
      expect(retry1.body.state.deliveries.filter((d) => d.revisionId === 'rev2')).toHaveLength(0);

      // Repeated retry -> deduplicated at mock destination, still 1 rev3 pub, 1 rev3 delivery, 0 rev2 delivery
      const retry2 = await apiJson<{
        deliveryStatus: string;
        state: RepairStateResponse;
      }>(
        '/api/repair/retry-delivery',
        {
          method: 'POST',
          body: JSON.stringify({
            deliveryKey: afterRestart.body.pendingDeliveryIntents[0].deliveryKey,
          }),
        },
        server2.baseUrl
      );
      expect(retry2.status).toBe(200);
      expect(retry2.body.deliveryStatus).toBe('DEDUPLICATED');
      expect(retry2.body.state.publicationLedger.filter((p) => p.revisionId === 'rev3')).toHaveLength(1);
      expect(retry2.body.state.deliveries.filter((d) => d.revisionId === 'rev3')).toHaveLength(1);
      expect(
        retry2.body.state.deliveries.find((d) => d.revisionId === 'rev3')?.duplicateAttemptsBlocked
      ).toBe(1);
      expect(retry2.body.state.deliveries.filter((d) => d.revisionId === 'rev2')).toHaveLength(0);
    } finally {
      if (server1) await server1.close();
      if (server2) await server2.close();
      fs.rmSync(outageDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('Demo 2C: keeps confirmed delivery authoritative when a concurrent retry or publish returns a late 503 after success', async () => {
    const raceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadoa-race-test-'));
    const transport = globalThis.fetch;

    let retrySrv1: RunningWorkbench | null = null;
    let retrySrv2: RunningWorkbench | null = null;
    let pubSrv: RunningWorkbench | null = null;

    try {
      // Case 1: Concurrent retry-delivery (Retry A held -> Retry B delivers -> Retry A released with 503)
      const retryDbPath = path.join(raceDir, 'retry-race.db');
      const retryArchiveDir = path.join(raceDir, 'retry-archives');
      retrySrv1 = await startWorkbenchServer({
        port: 0,
        dbPath: retryDbPath,
        archiveDir: retryArchiveDir,
      });

      await apiJson(
        '/api/repair/evaluate',
        { method: 'POST', body: JSON.stringify({ revisionId: 'rev2' }) },
        retrySrv1.baseUrl
      );
      await apiJson(
        '/api/repair/evaluate',
        { method: 'POST', body: JSON.stringify({ revisionId: 'rev3' }) },
        retrySrv1.baseUrl
      );

      retrySrv1.mockDestination.setOutageStatus(503);
      const initialOutage = await apiJson<{
        deliveryIntent: DeliveryIntentRecord;
      }>(
        '/api/repair/publish',
        { method: 'POST', body: JSON.stringify({ revisionId: 'rev3' }) },
        retrySrv1.baseUrl
      );
      expect(initialOutage.status).toBe(503);
      const stableKey = initialOutage.body.deliveryIntent.deliveryKey;

      await retrySrv1.close();
      retrySrv1 = null;

      retrySrv2 = await startWorkbenchServer({
        port: 0,
        dbPath: retryDbPath,
        archiveDir: retryArchiveDir,
      });

      const retryDestUrl = `${retrySrv2.mockDestinationBaseUrl}/mock-destination/deliver`;
      let signalSlowRetryStarted!: () => void;
      let releaseSlowRetry503!: () => void;
      const slowRetryStarted = new Promise<void>((resolve) => {
        signalSlowRetryStarted = resolve;
      });
      const slowRetryGate = new Promise<void>((resolve) => {
        releaseSlowRetry503 = resolve;
      });
      let retryDestCalls = 0;

      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
        if (String(args[0]) === retryDestUrl && retryDestCalls++ === 0) {
          signalSlowRetryStarted();
          await slowRetryGate;
          return new Response('late outage response', { status: 503 });
        }
        return transport(...args);
      }) as typeof fetch;

      const sendRetry = () =>
        transport(`${retrySrv2!.baseUrl}/api/repair/retry-delivery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deliveryKey: stableKey }),
        }).then(async (res) => ({
          status: res.status,
          body: (await res.json()) as {
            deliveryStatus: string;
            retryable: boolean;
            error: string | null;
            deliveryIntent: DeliveryIntentRecord;
            state: RepairStateResponse;
          },
        }));

      const slowRetryPromise = sendRetry();
      await slowRetryStarted;

      let fastRetry: Awaited<ReturnType<typeof sendRetry>>;
      let slowRetry: Awaited<ReturnType<typeof sendRetry>>;
      try {
        fastRetry = await sendRetry();
      } finally {
        releaseSlowRetry503();
        slowRetry = await slowRetryPromise;
        globalThis.fetch = transport;
      }

      expect(fastRetry.status).toBe(200);
      expect(fastRetry.body.deliveryStatus).toBe('DELIVERED');
      expect(fastRetry.body.retryable).toBe(false);
      expect(fastRetry.body.deliveryIntent.status).toBe('DELIVERED');
      expect(fastRetry.body.deliveryIntent.lastError).toBeNull();
      expect(fastRetry.body.deliveryIntent.lastHttpStatus).toBe(200);

      // Late 503 must NOT flip retryable/status or overwrite confirmed delivery metadata
      expect(slowRetry.status).toBe(200);
      expect(slowRetry.body.deliveryStatus).toBe('DEDUPLICATED');
      expect(slowRetry.body.retryable).toBe(false);
      expect(slowRetry.body.error).toBeNull();
      expect(slowRetry.body.deliveryIntent.status).toBe('DELIVERED');
      expect(slowRetry.body.deliveryIntent.lastError).toBeNull();
      expect(slowRetry.body.deliveryIntent.lastHttpStatus).toBe(200);
      expect(slowRetry.body.deliveryIntent.deliveredAt).toBe(
        fastRetry.body.deliveryIntent.deliveredAt
      );
      expect(slowRetry.body.state.pendingDeliveryIntents).toHaveLength(0);
      expect(
        slowRetry.body.state.publicationLedger.filter((p) => p.revisionId === 'rev3')
      ).toHaveLength(1);
      expect(
        slowRetry.body.state.deliveries.filter((d) => d.revisionId === 'rev3')
      ).toHaveLength(1);
      expect(
        slowRetry.body.state.deliveries.filter((d) => d.revisionId === 'rev2')
      ).toHaveLength(0);
      expect(
        slowRetry.body.state.deliveryAudit.some((a) => a.outcome === 'LATE_FAILURE_IGNORED')
      ).toBe(true);

      // Subsequent retry still dedupes cleanly
      const followUpRetry = await sendRetry();
      expect(followUpRetry.status).toBe(200);
      expect(followUpRetry.body.deliveryStatus).toBe('DEDUPLICATED');

      // Case 2: Concurrent publish (Publish A held -> Publish B delivers -> Publish A released with 503)
      const pubDbPath = path.join(raceDir, 'publish-race.db');
      const pubArchiveDir = path.join(raceDir, 'publish-archives');
      pubSrv = await startWorkbenchServer({
        port: 0,
        dbPath: pubDbPath,
        archiveDir: pubArchiveDir,
      });

      await apiJson(
        '/api/repair/evaluate',
        { method: 'POST', body: JSON.stringify({ revisionId: 'rev3' }) },
        pubSrv.baseUrl
      );

      const pubDestUrl = `${pubSrv.mockDestinationBaseUrl}/mock-destination/deliver`;
      let signalSlowPubStarted!: () => void;
      let releaseSlowPub503!: () => void;
      const slowPubStarted = new Promise<void>((resolve) => {
        signalSlowPubStarted = resolve;
      });
      const slowPubGate = new Promise<void>((resolve) => {
        releaseSlowPub503 = resolve;
      });
      let pubDestCalls = 0;

      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
        if (String(args[0]) === pubDestUrl && pubDestCalls++ === 0) {
          signalSlowPubStarted();
          await slowPubGate;
          return new Response('late publish outage', { status: 503 });
        }
        return transport(...args);
      }) as typeof fetch;

      const sendPublish = () =>
        transport(`${pubSrv!.baseUrl}/api/repair/publish`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revisionId: 'rev3' }),
        }).then(async (res) => ({
          status: res.status,
          body: (await res.json()) as {
            published: boolean;
            deliveryStatus: string;
            retryable: boolean;
            error: string | null;
            deliveryIntent: DeliveryIntentRecord;
            state: RepairStateResponse;
          },
        }));

      const slowPubPromise = sendPublish();
      await slowPubStarted;

      let fastPub: Awaited<ReturnType<typeof sendPublish>>;
      let slowPub: Awaited<ReturnType<typeof sendPublish>>;
      try {
        fastPub = await sendPublish();
      } finally {
        releaseSlowPub503();
        slowPub = await slowPubPromise;
        globalThis.fetch = transport;
      }

      expect(fastPub.status).toBe(200);
      expect(fastPub.body.deliveryStatus).toBe('DELIVERED');
      expect(slowPub.status).toBe(200);
      expect(slowPub.body.published).toBe(true);
      expect(slowPub.body.deliveryStatus).toBe('DEDUPLICATED');
      expect(slowPub.body.retryable).toBe(false);
      expect(slowPub.body.error).toBeNull();
      expect(slowPub.body.deliveryIntent.status).toBe('DELIVERED');
      expect(slowPub.body.deliveryIntent.lastError).toBeNull();
      expect(slowPub.body.deliveryIntent.lastHttpStatus).toBe(200);
      expect(slowPub.body.state.pendingDeliveryIntents).toHaveLength(0);
      expect(
        slowPub.body.state.publicationLedger.filter((p) => p.revisionId === 'rev3')
      ).toHaveLength(1);
      expect(
        slowPub.body.state.deliveries.filter((d) => d.revisionId === 'rev3')
      ).toHaveLength(1);
      expect(
        slowPub.body.state.deliveries.filter((d) => d.revisionId === 'rev2')
      ).toHaveLength(0);
    } finally {
      globalThis.fetch = transport;
      if (retrySrv1) await retrySrv1.close();
      if (retrySrv2) await retrySrv2.close();
      if (pubSrv) await pubSrv.close();
      fs.rmSync(raceDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('Demo 3A: tracks 3 distinct timestamps, withholds 200 vs 185 kt conflict, pins October snapshot & rule version, and prevents look-ahead leakage', async () => {
    const initial = await apiJson<ReconciliationStateResponse>('/api/reconciliation/state');
    expect(initial.status).toBe(200);
    expect(initial.body.latest.rawUnionKt).toBe(274.0);
    expect(initial.body.latest.status).toBe('CONFLICT_WITHHELD');
    expect(initial.body.latest.canonical100PctKt).toBeNull();
    expect(initial.body.latest.andrImplied100PctKt).toBe(200.0);
    expect(initial.body.latest.pmetImplied100PctKt).toBe(185.0);
    expect(initial.body.latest.discrepancyPct).toBe(7.5);

    // Save pinned October snapshot with default cutoff omitted
    const snapRes = await apiJson<{
      snapshot: SavedSnapshotRecord;
      state: ReconciliationStateResponse;
    }>('/api/reconciliation/snapshots', {
      method: 'POST',
      body: JSON.stringify({
        label: 'October 18, 2026 UTC Backtest Snapshot',
      }),
    });
    expect(snapRes.status).toBe(201);
    const octSnap = snapRes.body.snapshot;
    expect(octSnap.cutoffUtc).toBe('2026-10-18T23:59:59Z');
    expect(octSnap.status).toBe('CONFLICT_WITHHELD');
    expect(octSnap.canonical100PctKt).toBeNull();
    expect(octSnap.ruleVersion).toBe('recon-v1.0.0');
    expect(octSnap.evidence.map((e) => e.filingKey)).toEqual([
      'ANDR_Q3_2026_v1',
      'PMET_Q3_2026_v1',
    ]);

    const amend = await apiJson<{ ingested: boolean; state: ReconciliationStateResponse }>(
      '/api/reconciliation/amendment',
      { method: 'POST' }
    );
    expect(amend.status).toBe(200);
    expect(amend.body.ingested).toBe(true);

    const pmetV2 = amend.body.state.allObservations.find((o) => o.filingKey === 'PMET_Q3_2026_v2');
    expect(pmetV2).toBeDefined();
    expect(pmetV2!.sourcePublishedAt).toBe('2026-10-18T17:45:00Z');
    expect(pmetV2!.ingestedAt).toBe('2026-10-19T06:10:00Z');
    expect(pmetV2!.firstAvailableAt).toBe('2026-10-19T06:15:00Z');

    expect(amend.body.state.latest.rawUnionKt).toBe(280.0);
    expect(amend.body.state.latest.status).toBe('RECONCILED');
    expect(amend.body.state.latest.canonical100PctKt).toBe(200.0);

    expect(amend.body.state.octoberBacktest.status).toBe('CONFLICT_WITHHELD');
    expect(amend.body.state.octoberBacktest.canonical100PctKt).toBeNull();
    expect(
      amend.body.state.octoberBacktest.excludedAfterCutoff.map((o) => o.filingKey)
    ).toContain('PMET_Q3_2026_v2');

    expect(amend.body.state.naivePublishedComparison.status).toBe('RECONCILED');
    expect(amend.body.state.naivePublishedComparison.canonical100PctKt).toBe(200.0);

    // Switch active rule -> earlier October snapshot stays pinned to recon-v1.0.0
    const afterRuleSwitch = await apiJson<ReconciliationStateResponse>('/api/reconciliation/rule', {
      method: 'POST',
      body: JSON.stringify({ ruleVersion: 'recon-v1.1.0' }),
    });
    expect(afterRuleSwitch.status).toBe(200);
    const pinnedSnap = afterRuleSwitch.body.savedSnapshots.find(
      (s) => s.snapshotId === octSnap.snapshotId
    );
    expect(pinnedSnap?.ruleVersion).toBe('recon-v1.0.0');
    expect(pinnedSnap?.status).toBe('CONFLICT_WITHHELD');
    expect(pinnedSnap?.snapshotHash).toBe(octSnap.snapshotHash);

    // Restore recon-v1.0.0 active for next regression test
    await apiJson('/api/reconciliation/rule', {
      method: 'POST',
      body: JSON.stringify({ ruleVersion: 'recon-v1.0.0' }),
    });
  });

  it('Demo 3B: enforces instant-based cutoff equivalence (offsets & fractional seconds), exact availability boundary, HTTP 400 on invalid cutoffs, and canonical snapshot IDs/hashes', async () => {
    // 1. Equivalent October cutoffs: Z, .000Z, and +08:00 must ALL return CONFLICT_WITHHELD (never leaking PMET v2)
    for (const rawCutoff of [
      '2026-10-18T23:59:59Z',
      '2026-10-18T23:59:59.000Z',
      '2026-10-19T07:59:59+08:00',
    ]) {
      const encoded = encodeURIComponent(rawCutoff);
      const stateRes = await apiJson<ReconciliationStateResponse>(
        `/api/reconciliation/state?cutoffUtc=${encoded}`
      );
      expect(stateRes.status).toBe(200);
      expect(stateRes.body.octoberBacktest.cutoffUtc).toBe('2026-10-18T23:59:59Z');
      expect(stateRes.body.octoberBacktest.status).toBe('CONFLICT_WITHHELD');
      expect(stateRes.body.octoberBacktest.canonical100PctKt).toBeNull();
      expect(stateRes.body.octoberBacktest.pmetImplied100PctKt).toBe(185.0);

      const btRes = await apiJson<{
        cutoffUtc: string;
        available: ReconciliationEvaluation;
      }>(`/api/reconciliation/backtest?cutoffUtc=${encoded}`);
      expect(btRes.status).toBe(200);
      expect(btRes.body.cutoffUtc).toBe('2026-10-18T23:59:59Z');
      expect(btRes.body.available.status).toBe('CONFLICT_WITHHELD');
      expect(btRes.body.available.canonical100PctKt).toBeNull();
      expect(btRes.body.available.excludedAfterCutoff.map((o) => o.filingKey)).toContain(
        'PMET_Q3_2026_v2'
      );
    }

    // 2. Just before first_available_at (2026-10-19T06:15:00Z) -> CONFLICT_WITHHELD
    for (const justBefore of ['2026-10-19T06:14:59Z', '2026-10-19T06:14:59.999Z']) {
      const bt = await apiJson<{ available: ReconciliationEvaluation }>(
        `/api/reconciliation/backtest?cutoffUtc=${encodeURIComponent(justBefore)}`
      );
      expect(bt.status).toBe(200);
      expect(bt.body.available.status).toBe('CONFLICT_WITHHELD');
      expect(bt.body.available.canonical100PctKt).toBeNull();
    }

    // 3. Exact availability boundary (inclusive): Z, .000Z, and +08:00 all agree -> RECONCILED 200 kt
    for (const exactBoundary of [
      '2026-10-19T06:15:00Z',
      '2026-10-19T06:15:00.000Z',
      '2026-10-19T14:15:00+08:00',
    ]) {
      const encoded = encodeURIComponent(exactBoundary);
      const stateRes = await apiJson<ReconciliationStateResponse>(
        `/api/reconciliation/state?cutoffUtc=${encoded}`
      );
      expect(stateRes.status).toBe(200);
      expect(stateRes.body.octoberBacktest.cutoffUtc).toBe('2026-10-19T06:15:00Z');
      expect(stateRes.body.octoberBacktest.status).toBe('RECONCILED');
      expect(stateRes.body.octoberBacktest.canonical100PctKt).toBe(200.0);

      const btRes = await apiJson<{
        cutoffUtc: string;
        available: ReconciliationEvaluation;
      }>(`/api/reconciliation/backtest?cutoffUtc=${encoded}`);
      expect(btRes.status).toBe(200);
      expect(btRes.body.cutoffUtc).toBe('2026-10-19T06:15:00Z');
      expect(btRes.body.available.status).toBe('RECONCILED');
      expect(btRes.body.available.canonical100PctKt).toBe(200.0);
      expect(btRes.body.available.excludedAfterCutoff).toHaveLength(0);
    }

    // 4. Equivalent new snapshot cutoffs produce identical canonical cutoffUtc, snapshotId, and snapshotHash
    const snapZ = await apiJson<{ snapshot: SavedSnapshotRecord }>('/api/reconciliation/snapshots', {
      method: 'POST',
      body: JSON.stringify({
        label: 'Exact Oct 18 Z',
        cutoffUtc: '2026-10-18T23:59:59Z',
      }),
    });
    const snapOffset = await apiJson<{ snapshot: SavedSnapshotRecord }>(
      '/api/reconciliation/snapshots',
      {
        method: 'POST',
        body: JSON.stringify({
          label: 'Equivalent Oct 19 +08:00',
          cutoffUtc: '2026-10-19T07:59:59+08:00',
        }),
      }
    );
    const snapFrac = await apiJson<{ snapshot: SavedSnapshotRecord }>(
      '/api/reconciliation/snapshots',
      {
        method: 'POST',
        body: JSON.stringify({
          label: 'Equivalent Oct 18 .000Z',
          cutoffUtc: '2026-10-18T23:59:59.000Z',
        }),
      }
    );
    expect(snapZ.status).toBe(201);
    expect(snapOffset.status).toBe(201);
    expect(snapFrac.status).toBe(201);
    expect(snapOffset.body.snapshot.cutoffUtc).toBe('2026-10-18T23:59:59Z');
    expect(snapOffset.body.snapshot.snapshotId).toBe(snapZ.body.snapshot.snapshotId);
    expect(snapOffset.body.snapshot.snapshotHash).toBe(snapZ.body.snapshot.snapshotHash);
    expect(snapFrac.body.snapshot.snapshotId).toBe(snapZ.body.snapshot.snapshotId);
    expect(snapFrac.body.snapshot.snapshotHash).toBe(snapZ.body.snapshot.snapshotHash);

    // Equivalent boundary snapshots also produce identical IDs/hashes while preserving earlier October snapshot
    const bnd1 = await apiJson<{ snapshot: SavedSnapshotRecord }>('/api/reconciliation/snapshots', {
      method: 'POST',
      body: JSON.stringify({ label: 'Boundary Z', cutoffUtc: '2026-10-19T06:15:00Z' }),
    });
    const bnd2 = await apiJson<{ snapshot: SavedSnapshotRecord }>('/api/reconciliation/snapshots', {
      method: 'POST',
      body: JSON.stringify({ label: 'Boundary .000Z', cutoffUtc: '2026-10-19T06:15:00.000Z' }),
    });
    expect(bnd1.body.snapshot.status).toBe('RECONCILED');
    expect(bnd1.body.snapshot.canonical100PctKt).toBe(200.0);
    expect(bnd2.body.snapshot.snapshotId).toBe(bnd1.body.snapshot.snapshotId);
    expect(bnd2.body.snapshot.snapshotHash).toBe(bnd1.body.snapshot.snapshotHash);
    expect(bnd2.body.snapshot.cutoffUtc).toBe('2026-10-19T06:15:00Z');

    // 5. Invalid cutoffs return HTTP 400 across state, backtest, and snapshot creation
    for (const badCutoff of [
      'not-a-date',
      '',
      '2026-10-18',
      '2026-10-18T23:59:59',
      '2026-02-30T00:00:00Z',
    ]) {
      const enc = encodeURIComponent(badCutoff);
      const sRes = await apiJson<{ error: string }>(`/api/reconciliation/state?cutoffUtc=${enc}`);
      expect(sRes.status).toBe(400);
      expect(sRes.body.error).toContain('Invalid cutoffUtc');

      const bRes = await apiJson<{ error: string }>(`/api/reconciliation/backtest?cutoffUtc=${enc}`);
      expect(bRes.status).toBe(400);
      expect(bRes.body.error).toContain('Invalid cutoffUtc');

      const pRes = await apiJson<{ error: string }>('/api/reconciliation/snapshots', {
        method: 'POST',
        body: JSON.stringify({ label: 'Bad snapshot', cutoffUtc: badCutoff }),
      });
      expect(pRes.status).toBe(400);
      expect(pRes.body.error).toContain('Invalid cutoffUtc');
    }
  });

  it('resets cleanly back to opening Cordillera state with a live worker', async () => {
    const reset = await apiJson<{
      ok: boolean;
      triggers: TriggersStateResponse;
      repair: RepairStateResponse;
      reconciliation: ReconciliationStateResponse;
    }>('/api/reset', { method: 'POST' });

    expect(reset.status).toBe(200);
    expect(reset.body.ok).toBe(true);
    expect(reset.body.triggers.activeWorker?.status).toBe('RUNNING');
    expect(reset.body.triggers.lanes.durable_outbox.summary.publishedCount).toBe(0);
    expect(reset.body.repair.currentPublication.revisionId).toBe('rev1');
    expect(reset.body.repair.pendingDeliveryIntents).toHaveLength(0);
    expect(reset.body.repair.deliveries).toHaveLength(1);
    expect(reset.body.reconciliation.amendmentAvailable).toBe(false);
    expect(reset.body.reconciliation.savedSnapshots).toHaveLength(0);
  });
});
