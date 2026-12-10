import React, { useState } from 'react';
import type { TriggersStateResponse } from '../../shared/types';
import { api } from '../api';

interface Props {
  state: TriggersStateResponse;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onUpdate: (next: TriggersStateResponse) => void;
  onError: (msg: string | null) => void;
}

export const TriggersDemo: React.FC<Props> = ({ state, busy, setBusy, onUpdate, onError }) => {
  const [notice, setNotice] = useState<string | null>(null);
  const [midClaimSummary, setMidClaimSummary] = useState<{
    crashedWorkerId: string;
    crashedWorkerPid: number;
    recoveryWorkerId: string;
    recoveryWorkerPid: number;
    rowsAfterCrashBeforeRecovery: number;
    rowsAfterRecoveryAndReattempt: number;
  } | null>(null);

  const baseline = state.lanes.baseline_skip;
  const durable = state.lanes.durable_outbox;
  const midClaim = state.lanes.midclaim_recovery;

  async function runAction<T>(fn: () => Promise<T>, onSuccess: (res: T) => void) {
    setBusy(true);
    onError(null);
    setNotice(null);
    try {
      const res = await fn();
      onSuccess(res);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const filing2Queued = durable.triggers.some(
    (t) => t.filingId === 'PMET_Q3_2026' && t.status === 'QUEUED'
  );
  const filing2Completed = durable.triggers.some(
    (t) => t.filingId === 'PMET_Q3_2026' && t.status === 'COMPLETED'
  );

  const durableWorkerPids = new Set(durable.results.map((r) => r.workerPid));

  return (
    <div className="section-stack" data-testid="triggers-screen">
      <div className="card">
        <div className="card-header">
          <div>
            <div className="card-eyebrow">01 · Monitors & Triggers</div>
            <h2 className="card-title">1 · Durable Workflow Triggers (Lead Demo)</h2>
            <p className="card-subtitle">
              Reproduces Kadoa’s documented skip-on-busy trigger behavior side by side with a durable
              SQLite outbox, immutable filing byte archive, real OS worker restart, and mid-claim
              crash recovery.
            </p>
          </div>
          <div className="action-row">
            {state.activeWorker ? (
              <span className="badge badge-pass tabular" data-testid="active-worker-badge">
                Worker {state.activeWorker.workerInstanceId} · PID {state.activeWorker.pid}
              </span>
            ) : (
              <span className="badge badge-warn">Worker stopped</span>
            )}
          </div>
        </div>

        {notice && (
          <div className="callout callout-pass" style={{ marginBottom: 12 }} role="status">
            {notice}
          </div>
        )}

        <div className="grid-2">
          {/* Isolated Baseline Lane */}
          <div
            className={`card card-recessed lane-card ${
              baseline.summary.skippedCount > 0 ? 'lane-card--fail' : 'lane-card--neutral'
            }`}
            data-testid="baseline-lane"
          >
            <div className="card-header">
              <div>
                <div className="card-eyebrow">Before · Documented Skip-on-Busy</div>
                <h3 className="card-title">Baseline · Skip-on-Busy (Isolated)</h3>
                <p className="card-subtitle">
                  Filing #2 arrives while Filing #1 is extracting and is dropped without queueing.
                </p>
              </div>
              <span
                className={`badge ${
                  baseline.summary.skippedCount > 0 ? 'badge-fail' : 'badge-neutral'
                }`}
                data-testid="baseline-status-badge"
              >
                {baseline.summary.skippedCount > 0
                  ? `${baseline.summary.committedResultsCount}/2 extracted · ${baseline.summary.skippedCount} skipped`
                  : 'Ready to run'}
              </span>
            </div>

            <div className="action-row" style={{ marginBottom: 12 }}>
              <button
                type="button"
                className="btn"
                disabled={busy}
                data-testid="btn-run-baseline"
                onClick={() =>
                  void runAction(api.runBaselineBurst, (next) => {
                    onUpdate(next);
                    setNotice(
                      'Baseline burst finished: ANDR_Q3_2026_v1 extracted; PMET_Q3_2026_v1 was skipped mid-run.'
                    );
                  })
                }
              >
                Run Baseline Burst
              </button>
            </div>

            <div className="metric-strip" style={{ marginBottom: 12 }}>
              <div className="metric-box">
                <div className="metric-label">Filings published</div>
                <div className="metric-value tabular">{baseline.summary.publishedCount}</div>
              </div>
              <div className="metric-box">
                <div className="metric-label">Skipped mid-run</div>
                <div
                  className="metric-value tabular"
                  style={{
                    color: baseline.summary.skippedCount > 0 ? 'var(--fail-ink)' : undefined,
                  }}
                  data-testid="baseline-skipped-count"
                >
                  {baseline.summary.skippedCount}
                </div>
              </div>
              <div className="metric-box">
                <div className="metric-label">Committed extractions</div>
                <div className="metric-value tabular" data-testid="baseline-committed-count">
                  {baseline.summary.committedResultsCount}
                </div>
              </div>
            </div>

            {baseline.triggers.length > 0 ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Filing rev</th>
                      <th>Bound hash</th>
                      <th>Trigger status</th>
                      <th>Extracted</th>
                    </tr>
                  </thead>
                  <tbody>
                    {baseline.triggers.map((t) => {
                      const res = baseline.results.find(
                        (r) => r.filingId === t.filingId && r.docHash === t.docHash
                      );
                      return (
                        <tr key={t.triggerId}>
                          <td className="mono">
                            {t.filingId}_{t.docRevision}
                          </td>
                          <td className="mono">{t.docHash.slice(0, 10)}</td>
                          <td>
                            <span
                              className={`badge ${
                                t.status === 'COMPLETED' ? 'badge-pass' : 'badge-fail'
                              }`}
                            >
                              {t.status}
                            </span>
                          </td>
                          <td className="tabular">
                            {res ? `${res.extractedKt.toFixed(1)} kt` : 'Missed (0 rows)'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="callout">
                Click <strong>Run Baseline Burst</strong> to reproduce mid-run trigger loss on{' '}
                <span className="mono">PMET_Q3_2026_v1</span>.
              </div>
            )}
          </div>

          {/* Isolated Durable Outbox Lane */}
          <div
            className={`card card-elevated lane-card ${
              durable.summary.committedResultsCount === 2
                ? 'lane-card--pass'
                : filing2Queued
                  ? 'lane-card--warn'
                  : 'lane-card--copper'
            }`}
            data-testid="durable-lane"
          >
            <div className="card-header">
              <div>
                <div className="card-eyebrow">After · Durable Outbox Recovery</div>
                <h3 className="card-title">Durable Outbox · Archive + Restart + Replay</h3>
                <p className="card-subtitle">
                  Archives exact filing bytes, binds triggers to revision + SHA-256, survives a real
                  worker PID restart, and deduplicates replays.
                </p>
              </div>
              <span
                className={`badge ${
                  durable.summary.committedResultsCount === 2
                    ? 'badge-pass'
                    : filing2Queued
                      ? 'badge-warn'
                      : 'badge-neutral'
                }`}
                data-testid="durable-status-badge"
              >
                {durable.summary.committedResultsCount === 2
                  ? '2/2 committed · 0 dropped'
                  : filing2Queued
                    ? '1 completed · Filing #2 QUEUED'
                    : 'Ready to run'}
              </span>
            </div>

            <div className="action-row" style={{ marginBottom: 12 }}>
              <button
                type="button"
                className={`btn ${!filing2Queued && !filing2Completed ? 'btn-primary' : ''}`}
                disabled={busy}
                data-testid="btn-run-durable-burst"
                onClick={() =>
                  void runAction(api.runDurableBurst, (next) => {
                    onUpdate(next);
                    setNotice(
                      'Durable burst archived both filings: Filing #1 completed on Worker #1 while Filing #2 stays persisted QUEUED.'
                    );
                  })
                }
              >
                1. Publish Durable Burst
              </button>
              <button
                type="button"
                className={`btn ${filing2Queued ? 'btn-primary' : ''}`}
                disabled={busy || !filing2Queued}
                data-testid="btn-restart-worker"
                onClick={() =>
                  void runAction(api.restartWorkerAndDrain, (next) => {
                    onUpdate(next);
                    setNotice(
                      `Worker restarted (now ${next.activeWorker?.workerInstanceId} · PID ${next.activeWorker?.pid}); queued PMET_Q3_2026_v1 drained from archived bytes.`
                    );
                  })
                }
              >
                2. Restart Worker & Drain
              </button>
              <button
                type="button"
                className={`btn ${filing2Completed && durable.summary.deduplicatedReplays === 0 ? 'btn-primary' : ''}`}
                disabled={busy || !filing2Completed}
                data-testid="btn-replay-trigger"
                onClick={() =>
                  void runAction(
                    () => api.replayTrigger('durable_outbox', 'PMET_Q3_2026_v1'),
                    (res) => {
                      onUpdate(res.state);
                      setNotice(
                        'Replayed PMET_Q3_2026_v1 trigger: deduplicated cleanly (still 1 extraction per filing revision).'
                      );
                    }
                  )
                }
              >
                3. Replay Filing #2
              </button>
            </div>

            <div className="metric-strip" style={{ marginBottom: 12 }}>
              <div className="metric-box">
                <div className="metric-label">Queued</div>
                <div className="metric-value tabular" data-testid="durable-queued-count">
                  {durable.summary.queuedCount}
                </div>
              </div>
              <div className="metric-box">
                <div className="metric-label">Committed results</div>
                <div
                  className="metric-value tabular"
                  style={{
                    color:
                      durable.summary.committedResultsCount === 2 ? 'var(--pass-ink)' : undefined,
                  }}
                  data-testid="durable-committed-count"
                >
                  {durable.summary.committedResultsCount}
                </div>
              </div>
              <div className="metric-box metric-box--copper">
                <div className="metric-label">Distinct worker PIDs</div>
                <div
                  className={`metric-value tabular ${durableWorkerPids.size >= 2 ? 'metric-value--copper' : ''}`}
                  data-testid="durable-worker-pids-count"
                >
                  {durableWorkerPids.size}
                </div>
              </div>
              <div className="metric-box">
                <div className="metric-label">Replays deduplicated</div>
                <div className="metric-value tabular" data-testid="durable-replays-count">
                  {durable.summary.deduplicatedReplays}
                </div>
              </div>
            </div>

            {durable.triggers.length > 0 ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Filing rev</th>
                      <th>Archive hash</th>
                      <th>Status</th>
                      <th>Worker PID</th>
                      <th>Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {durable.triggers.map((t) => {
                      const res = durable.results.find(
                        (r) => r.filingId === t.filingId && r.docHash === t.docHash
                      );
                      return (
                        <tr key={t.triggerId}>
                          <td className="mono">
                            {t.filingId}_{t.docRevision}
                          </td>
                          <td className="mono">{t.docHash.slice(0, 10)}</td>
                          <td>
                            <span
                              className={`badge ${
                                t.status === 'COMPLETED'
                                  ? 'badge-pass'
                                  : t.status === 'QUEUED'
                                    ? 'badge-warn'
                                    : 'badge-accent'
                              }`}
                            >
                              {t.status}
                            </span>
                          </td>
                          <td className="mono tabular">
                            {res ? `${res.workerInstanceId} (${res.workerPid})` : 'Awaiting restart'}
                          </td>
                          <td className="tabular nowrap-cell">
                            {res
                              ? `${res.extractedKt.toFixed(1)} kt · SHA ok`
                              : 'Persisted in outbox'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="callout">
                Run steps <strong>1 → 2 → 3</strong> to see Filing #2 survive a real OS worker
                restart and remain idempotent under replay.
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Mid-Claim Worker Crash & Lease Recovery Panel */}
      <div className="card" data-testid="midclaim-panel">
        <div className="card-header">
          <div>
            <div className="card-eyebrow">Fault Injection · Lease Reclaim & Idempotency</div>
            <h3 className="card-title">Mid-Claim Worker Crash & Duplicate Re-Attempt Proof</h3>
            <p className="card-subtitle">
              Stops Worker A immediately after it claims <span className="mono">PMET_Q3_2026_v1</span>{' '}
              (before commit), spawns Worker B to reclaim the expired lease, and forces a second
              processing attempt to verify exactly 1 committed extraction result.
            </p>
          </div>
          <button
            type="button"
            className="btn"
            disabled={busy}
            data-testid="btn-midclaim-crash"
            onClick={() =>
              void runAction(api.runMidClaimCrash, (res) => {
                onUpdate(res.state);
                setMidClaimSummary({
                  crashedWorkerId: res.crashedWorkerId,
                  crashedWorkerPid: res.crashedWorkerPid,
                  recoveryWorkerId: res.recoveryWorkerId,
                  recoveryWorkerPid: res.recoveryWorkerPid,
                  rowsAfterCrashBeforeRecovery: res.rowsAfterCrashBeforeRecovery,
                  rowsAfterRecoveryAndReattempt: res.rowsAfterRecoveryAndReattempt,
                });
                setNotice(
                  `Mid-claim crash verified: ${res.crashedWorkerId} (PID ${res.crashedWorkerPid}) stopped after claim; ${res.recoveryWorkerId} (PID ${res.recoveryWorkerPid}) recovered and committed ${res.rowsAfterRecoveryAndReattempt} row even after a forced re-attempt.`
                );
              })
            }
          >
            Run Mid-Claim Crash & Recovery Test
          </button>
        </div>

        {midClaimSummary || midClaim.results.length > 0 ? (
          <div className="metric-strip">
            <div className="metric-box">
              <div className="metric-label">Stopped after claim</div>
              <div className="metric-value mono" style={{ fontSize: 14 }}>
                {midClaimSummary
                  ? `${midClaimSummary.crashedWorkerId} (PID ${midClaimSummary.crashedWorkerPid})`
                  : 'Recorded in log'}
              </div>
              <div className="metric-note">
                Rows committed pre-recovery: {midClaimSummary?.rowsAfterCrashBeforeRecovery ?? 0}
              </div>
            </div>
            <div className="metric-box">
              <div className="metric-label">Recovery worker</div>
              <div className="metric-value mono" style={{ fontSize: 14 }}>
                {midClaim.results[0]
                  ? `${midClaim.results[0].workerInstanceId} (PID ${midClaim.results[0].workerPid})`
                  : '—'}
              </div>
              <div className="metric-note">
                Reclaimed on attempt #{midClaim.results[0]?.attemptNumber ?? 2}
              </div>
            </div>
            <div className="metric-box">
              <div className="metric-label">Trigger executions</div>
              <div className="metric-value tabular" data-testid="midclaim-trigger-count">
                {midClaim.triggers.length}
              </div>
              <div className="metric-note">Initial + forced re-attempt</div>
            </div>
            <div className="metric-box">
              <div className="metric-label">Committed results</div>
              <div
                className="metric-value tabular"
                style={{ color: 'var(--pass-ink)' }}
                data-testid="midclaim-committed-count"
              >
                {midClaim.summary.committedResultsCount}
              </div>
              <div className="metric-note">Unique per (lane, filing, rev, hash)</div>
            </div>
          </div>
        ) : (
          <div className="callout">
            Click <strong>Run Mid-Claim Crash & Recovery Test</strong> to exercise lease expiry
            reclaim after an abrupt pre-commit worker exit and commit-level deduplication.
          </div>
        )}
      </div>

      {/* Technical Details: Archived Bytes & Worker Lifecycle */}
      <details className="disclosure">
        <summary>
          <span>
            Archived filing bytes ({state.archives.length}) & worker OS lifecycle (
            {state.workerHistory.length})
          </span>
          <span className="mono">Inspect SQLite WAL evidence</span>
        </summary>
        <div className="disclosure-body section-stack">
          {state.archives.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Archive ID</th>
                    <th>Filing revision</th>
                    <th>HTML SHA-256</th>
                    <th>Archived bytes</th>
                    <th>Synthetic source</th>
                  </tr>
                </thead>
                <tbody>
                  {state.archives.map((a) => (
                    <tr key={a.archiveId}>
                      <td className="mono">{a.archiveId}</td>
                      <td className="mono">
                        {a.filingId}_{a.docRevision}
                      </td>
                      <td className="mono">{a.docHash.slice(0, 16)}…</td>
                      <td className="tabular">
                        {a.htmlBytes} B HTML · {a.pdfBytes} B PDF
                      </td>
                      <td>
                        <div className="action-row">
                          <a
                            className="link-pill"
                            href={`/fixtures/${a.filingId}_${a.docRevision}.html`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            HTML
                          </a>
                          <a
                            className="link-pill"
                            href={`/fixtures/${a.filingId}_${a.docRevision}.pdf`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            PDF
                          </a>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Worker ID</th>
                  <th>OS PID</th>
                  <th>Status</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {state.workerHistory.map((w) => (
                  <tr key={w.workerInstanceId}>
                    <td className="mono">{w.workerInstanceId}</td>
                    <td className="mono tabular">{w.pid}</td>
                    <td>
                      <span
                        className={`badge ${
                          w.status === 'RUNNING'
                            ? 'badge-pass'
                            : w.status === 'CRASHED_AFTER_CLAIM'
                              ? 'badge-fail'
                              : 'badge-neutral'
                        }`}
                      >
                        {w.status}
                      </span>
                    </td>
                    <td>{w.reason ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>
  );
};
