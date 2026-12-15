import React, { useState } from 'react';
import type { TriggersStateResponse } from '../../shared/types';
import { api } from '../api';
import './triggers.css';

interface Props {
  state: TriggersStateResponse;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onUpdate: (next: TriggersStateResponse) => void;
  onError: (msg: string | null) => void;
}

const filings = [
  { id: 'ANDR_Q3_2026', issuer: 'Andes Resources' },
  { id: 'PMET_Q3_2026', issuer: 'Pacific Metals' },
];

type Lane = TriggersStateResponse['lanes']['baseline_skip'];

function FilingPaths({ lane }: { lane: Lane }) {
  return (
    <div className="filing-paths">
      {filings.map(({ id, issuer }) => {
        const trigger = lane.triggers.find((row) => row.filingId === id);
        const result = lane.results.find((row) => row.triggerId === trigger?.triggerId);
        const status = trigger?.status ?? 'READY';
        const step = {
          READY: 'Awaiting run',
          CLAIMED: 'Processing',
          COMPLETED: `PID ${result?.workerPid}`,
          SKIPPED_TARGET_BUSY: 'Worker busy',
          QUEUED: 'Saved to disk',
        }[status];
        const output = {
          READY: 'Pending',
          CLAIMED: 'Running',
          COMPLETED: `${result?.extractedKt.toFixed(1)} kt`,
          SKIPPED_TARGET_BUSY: 'Skipped',
          QUEUED: 'Queued',
        }[status];
        return (
          <div key={id} className="filing-path" data-status={status}>
            <div className="filing-source">
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
                <path d="M5 2h9l5 5v15H5zM14 2v6h5M8 12h8M8 16h6" />
              </svg>
              <div>{issuer}<small>Q3 2026</small></div>
            </div>
            <div className="filing-track" key={step}><span>{step}</span></div>
            <div className="filing-output" key={output}>
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="10" cy="10" r="8"/>
                <path d={result ? 'M6 10l3 3 5-6' : status === 'SKIPPED_TARGET_BUSY' ? 'M7 7l6 6m0-6-6 6' : 'M10 5v5l3 2'} />
              </svg>
              {output}
            </div>
          </div>
        );
      })}
    </div>
  );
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
      <div className="scene-head">
        <div>
          <h2>Filing recovery</h2>
          <p>The Pacific Metals report arrives while the worker is processing the Andes Resources filing.</p>
        </div>
        {state.activeWorker ? (
          <span className="filing-worker" data-testid="active-worker-badge">
            Worker online · PID {state.activeWorker.pid}
          </span>
        ) : (
          <span className="badge badge-warn">Worker stopped</span>
        )}
      </div>

      <div className="filing-comparison">
        <section className="filing-lane" data-testid="baseline-lane">
          <div className="filing-heading">
            <div>
              <h3>Skip when busy</h3>
              <p>Process only what the worker can take.</p>
            </div>
            <div className="filing-total" data-testid="baseline-status-badge"
              style={{ color: baseline.summary.skippedCount ? 'var(--fail-ink)' : undefined }}>
              <strong data-testid="baseline-committed-count">{baseline.summary.committedResultsCount}</strong>
              {' / 2'}<small>extracted</small>
            </div>
          </div>
          <FilingPaths lane={baseline} />
          <div className="filing-counts">
            <span>Submitted <b>{baseline.summary.publishedCount}</b></span>
            <span>Skipped <b data-testid="baseline-skipped-count">{baseline.summary.skippedCount}</b></span>
          </div>
          <div className="filing-controls">
            <button
              type="button"
              className={`btn ${!baseline.triggers.length && !durable.triggers.length ? 'btn-primary' : ''}`}
              disabled={busy}
              data-testid="btn-run-baseline"
              onClick={() => void runAction(api.runBaselineBurst, (next) => {
                onUpdate(next);
                setNotice('The worker finished Andes Resources but skipped Pacific Metals. No second result was saved.');
              })}
            >
              Run baseline
            </button>
          </div>
        </section>

        <section className="filing-lane" data-testid="durable-lane">
          <div className="filing-heading">
            <div>
              <h3>Durable queue</h3>
              <p>Keep the second filing through a restart.</p>
            </div>
            <div className="filing-total" data-testid="durable-status-badge"
              style={{ color: filing2Completed ? 'var(--pass-ink)' : filing2Queued ? 'var(--warn-ink)' : undefined }}>
              <strong data-testid="durable-committed-count">{durable.summary.committedResultsCount}</strong>
              {' / 2'}<small>extracted</small>
            </div>
          </div>
          <FilingPaths lane={durable} />
          <div className="filing-counts">
            <span>Queued <b data-testid="durable-queued-count">{durable.summary.queuedCount}</b></span>
            <span>Workers <b data-testid="durable-worker-pids-count">{durableWorkerPids.size}</b></span>
            <span>Replays blocked <b data-testid="durable-replays-count">{durable.summary.deduplicatedReplays}</b></span>
          </div>
          <div className="filing-controls">
            <button
              type="button"
              className={`btn ${baseline.triggers.length && !durable.triggers.length ? 'btn-primary' : ''}`}
              disabled={busy}
              data-testid="btn-run-durable-burst"
              onClick={() => void runAction(api.runDurableBurst, (next) => {
                onUpdate(next);
                setNotice('Both filings are archived. Pacific Metals is waiting in SQLite. Restart the worker to recover it.');
              })}
            >
              Run with queue
            </button>
            <button
              type="button"
              className={`btn ${filing2Queued ? 'btn-primary' : ''}`}
              disabled={busy || !filing2Queued}
              data-testid="btn-restart-worker"
              onClick={() => void runAction(api.restartWorkerAndDrain, (next) => {
                onUpdate(next);
                setNotice(`Worker ${next.activeWorker?.pid} recovered Pacific Metals from the archive. Both filings are now available.`);
              })}
            >
              Restart worker
            </button>
            <button
              type="button"
              className={`btn ${filing2Completed && !durable.summary.deduplicatedReplays ? 'btn-primary' : ''}`}
              disabled={busy || !filing2Completed}
              data-testid="btn-replay-trigger"
              onClick={() => void runAction(
                () => api.replayTrigger('durable_outbox', 'PMET_Q3_2026_v1'),
                (res) => {
                  onUpdate(res.state);
                  setNotice('Pacific Metals was already processed. Replaying the filing created no duplicate result.');
                }
              )}
            >
              Replay filing
            </button>
          </div>
        </section>
      </div>

      <div className="filing-note" role="status">
        <svg aria-hidden="true" viewBox="0 0 20 20" stroke="currentColor" strokeLinecap="round" fill="none" strokeWidth="1.6">
          <circle cx="10" cy="10" r="8"/><path d="M10 9v5M10 6v.2"/>
        </svg>
        {busy ? 'Processing…' : notice ?? 'Compare the same two filings with and without a queue. Each run uses its own results.'}
      </div>

      {/* Mid-Claim Worker Crash & Lease Recovery Panel */}
      <div className="card" data-testid="midclaim-panel">
        <div className="card-header">
          <div>
            <h3 className="card-title">Crash recovery</h3>
            <p className="card-subtitle">
              Stop a worker before it saves the result, retry the job and check for duplicates.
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
                  `Worker ${res.crashedWorkerPid} stopped. Worker ${res.recoveryWorkerPid} took over and saved ${res.rowsAfterRecoveryAndReattempt} result across two attempts.`
                );
              })
            }
          >
            Test crash recovery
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
        ) : null}
      </div>

      {/* Technical Details: Archived Bytes & Worker Lifecycle */}
      <details className="disclosure">
        <summary>
          <span>
            Archived filings ({state.archives.length}) and worker history (
            {state.workerHistory.length})
          </span>
          <span className="mono">Inspect SQLite WAL evidence</span>
        </summary>
        <div className="disclosure-body section-stack">
          {[baseline, durable].map((lane, index) => lane.triggers.length > 0 && (
            <div key={index} className="table-wrap">
              <table>
                <caption>{index === 0 ? 'Skip when busy' : 'Durable queue'}</caption>
                <thead>
                  <tr><th>Filing</th><th>SHA-256</th><th>Status</th><th>Worker</th><th>Result</th></tr>
                </thead>
                <tbody>
                  {lane.triggers.map((trigger) => {
                    const result = lane.results.find((row) => row.triggerId === trigger.triggerId);
                    return (
                      <tr key={trigger.triggerId}>
                        <td className="mono">{trigger.filingId}_{trigger.docRevision}</td>
                        <td className="mono">{trigger.docHash.slice(0, 16)}…</td>
                        <td>{trigger.status}</td>
                        <td>{result ? `${result.workerInstanceId} (PID ${result.workerPid})` : 'None'}</td>
                        <td>{result ? `${result.extractedKt.toFixed(1)} kt · ${result.hashVerified ? 'Hash verified' : 'Unverified'}` : 'No result'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ))}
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
