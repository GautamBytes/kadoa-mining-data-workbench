import React, { useState } from 'react';
import type { ParserRevisionId, RepairStateResponse } from '../../shared/types';
import { api, type PublishOrRetryResponse } from '../api';

interface Props {
  state: RepairStateResponse;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onUpdate: (next: RepairStateResponse) => void;
  onError: (msg: string | null) => void;
}

export const RepairDemo: React.FC<Props> = ({ state, busy, setBusy, onUpdate, onError }) => {
  const [selectedRev, setSelectedRev] = useState<ParserRevisionId>('rev2');
  const [feedback, setFeedback] = useState<{ kind: 'pass' | 'fail' | 'warn'; text: string } | null>(
    null
  );

  const latestByRev = new Map(
    (['rev1', 'rev2', 'rev3'] as ParserRevisionId[]).map((rev) => [
      rev,
      state.verifications.find((v) => v.revisionId === rev) ?? null,
    ])
  );

  const activeVerification =
    latestByRev.get(selectedRev) ?? state.verifications[0] ?? null;
  const activeRevisionSpec =
    state.revisions.find((r) => r.revisionId === selectedRev) ?? state.revisions[1];

  const rev2Ver = latestByRev.get('rev2');
  const rev3Ver = latestByRev.get('rev3');
  const rev3Published = state.currentPublication.revisionId === 'rev3';
  const pendingIntent = state.pendingDeliveryIntents[0] ?? null;
  const rev3Delivery = state.deliveries.find((d) => d.revisionId === 'rev3') ?? null;
  const rev2Deliveries = state.deliveries.filter((d) => d.revisionId === 'rev2').length;

  async function toggleOutage() {
    setBusy(true);
    onError(null);
    try {
      const next = await api.setDestinationOutage(!state.mockDestinationOutage);
      onUpdate(next);
      setFeedback({
        kind: next.mockDestinationOutage ? 'warn' : 'pass',
        text: next.mockDestinationOutage
          ? 'Mock Snowflake destination set to return HTTP 503 (simulated outage). Publishing rev3 will commit publication + retryable intent.'
          : 'Mock Snowflake destination restored to HTTP 200 OK. Any pending delivery intent can now be retried cleanly.',
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function evaluateRev(revisionId: ParserRevisionId) {
    setBusy(true);
    onError(null);
    setSelectedRev(revisionId);
    try {
      const res = await api.evaluateRepair(revisionId);
      onUpdate(res.state);
      if (res.verification.verdict === 'FAILED_EXTRACT') {
        setFeedback({
          kind: 'warn',
          text: `${revisionId} failed extraction on the shifted Q3 5-column layout; last good Q2 publication stays pinned.`,
        });
      } else if (res.verification.verdict === 'BLOCKED') {
        setFeedback({
          kind: 'fail',
          text: `${revisionId} passed all 4 ordinary DQ checks but was BLOCKED by the Repair Verification Gate (${res.verification.extractedQ3Kt?.toFixed(1)} kt read from "${res.verification.extractedColumnHeader}"). Last good publication remains pinned with 0 new deliveries.`,
        });
      } else {
        setFeedback({
          kind: 'pass',
          text: `${revisionId} passed all ordinary DQ and semantic gate checks (${res.verification.extractedQ3Kt?.toFixed(1)} kt from "${res.verification.extractedColumnHeader}"). Ready to publish.`,
        });
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function publishRev(revisionId: ParserRevisionId) {
    setBusy(true);
    onError(null);
    setSelectedRev(revisionId);
    try {
      const res = await api.publishRepair(revisionId);
      onUpdate(res.state);
      setFeedback({
        kind: 'pass',
        text:
          res.deliveryStatus === 'DEDUPLICATED'
            ? `Retry delivery for ${revisionId} deduplicated at mock Snowflake destination — still 1 committed delivery for ${res.state.currentPublication.jobId}.`
            : `Published ${revisionId} (${res.state.currentPublication.publishedContainedCuKt.toFixed(1)} kt) and recorded 1 clean delivery at mock Snowflake.`,
      });
    } catch (err) {
      const typed = err as Error & {
        status?: number;
        body?: Partial<PublishOrRetryResponse> & { state?: RepairStateResponse };
      };
      if (typed.status === 409 && typed.body?.state) {
        onUpdate(typed.body.state);
        setFeedback({
          kind: 'fail',
          text: `Server blocked publish of ${revisionId}: ${typed.message}`,
        });
      } else if (typed.status === 503 && typed.body?.state) {
        onUpdate(typed.body.state);
        setFeedback({
          kind: 'warn',
          text: typed.message,
        });
      } else {
        onError(typed.message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRetryDelivery(deliveryKey?: string, revisionId?: ParserRevisionId) {
    setBusy(true);
    onError(null);
    try {
      const res = await api.retryRepairDelivery({ deliveryKey, revisionId });
      onUpdate(res.state);
      setFeedback({
        kind: 'pass',
        text:
          res.deliveryStatus === 'DEDUPLICATED'
            ? `Repeated retry for ${res.deliveryIntent.revisionId} deduplicated at mock Snowflake — still 1 committed delivery (key ${res.deliveryIntent.deliveryKey}).`
            : `Retry delivery succeeded for ${res.deliveryIntent.revisionId} (${res.deliveryIntent.containedCuKt.toFixed(1)} kt) using stable key ${res.deliveryIntent.deliveryKey}.`,
      });
    } catch (err) {
      const typed = err as Error & {
        status?: number;
        body?: Partial<PublishOrRetryResponse> & { state?: RepairStateResponse };
      };
      if (typed.status === 503 && typed.body?.state) {
        onUpdate(typed.body.state);
        setFeedback({
          kind: 'warn',
          text: typed.message,
        });
      } else {
        onError(typed.message);
      }
    } finally {
      setBusy(false);
    }
  }

  const highlightedColIdx =
    activeVerification && activeVerification.rows.length > 0
      ? activeVerification.rows[0].sourceColumnIndex
      : -1;

  return (
    <div className="section-stack" data-testid="repair-screen">
      {/* Durable Publication & Mock Destination Strip */}
      <div className="card">
        <div className="card-header">
          <div>
            <div className="card-eyebrow">02 · Pipelines & Semantic Gate</div>
            <h2 className="card-title">2 · Repair Verification Gate (Pipelines)</h2>
            <p className="card-subtitle">
              Runs actual parser revisions against the shifted Q3 Andes Resources fixture. Blocks
              silent column swaps even when ordinary format, range, and completeness checks pass,
              and tracks publication and destination delivery independently.
            </p>
          </div>
          <div className="action-row">
            <a
              className="link-pill"
              href={state.targetFiling.htmlUrl}
              target="_blank"
              rel="noreferrer"
            >
              Q3 HTML Fixture
            </a>
            <a
              className="link-pill"
              href={state.targetFiling.pdfUrl}
              target="_blank"
              rel="noreferrer"
            >
              Q3 PDF Fixture
            </a>
            <button
              type="button"
              className={`btn btn-sm ${state.mockDestinationOutage ? 'btn-danger-outline' : ''}`}
              disabled={busy}
              data-testid="btn-toggle-outage"
              onClick={() => void toggleOutage()}
            >
              {state.mockDestinationOutage
                ? 'Mock Destination: 503 Outage (Restore)'
                : 'Simulate Destination 503'}
            </button>
          </div>
        </div>

        <div className="metric-strip" style={{ marginBottom: 14 }}>
          <div className="metric-box">
            <div className="metric-label">Published dataset job</div>
            <div className="metric-value mono" style={{ fontSize: 13 }} data-testid="published-job-id">
              {state.currentPublication.jobId}
            </div>
            <div className="metric-note">
              Pinned rev: <strong className="mono">{state.currentPublication.revisionId}</strong>
            </div>
          </div>
          <div className="metric-box metric-box--copper">
            <div className="metric-label">Published contained Cu</div>
            <div className="metric-value metric-value--copper tabular" data-testid="published-cu-kt">
              {state.currentPublication.publishedContainedCuKt.toFixed(1)} kt
            </div>
            <div className="metric-note">{state.currentPublication.filingKey}</div>
          </div>
          <div className="metric-box">
            <div className="metric-label">Delivery status</div>
            <div style={{ marginTop: 4 }}>
              {pendingIntent ? (
                <span className="badge badge-warn" data-testid="delivery-sync-status">
                  {pendingIntent.status} ({pendingIntent.revisionId})
                </span>
              ) : (
                <span className="badge badge-pass" data-testid="delivery-sync-status">
                  DELIVERED ({state.currentPublication.revisionId})
                </span>
              )}
            </div>
            <div className="metric-note">
              {pendingIntent
                ? `Attempts: ${pendingIntent.attemptCount} · HTTP ${pendingIntent.lastHttpStatus ?? 'ERR'}`
                : 'Synced with MOCK_SNOWFLAKE'}
            </div>
          </div>
          <div className="metric-box">
            <div className="metric-label">Bad candidate (rev2) deliveries</div>
            <div
              className="metric-value tabular"
              style={{ color: 'var(--pass-ink)' }}
              data-testid="rev2-delivery-count"
            >
              {rev2Deliveries}
            </div>
            <div className="metric-note">Must stay 0 when blocked</div>
          </div>
          <div className="metric-box">
            <div className="metric-label">Mock Snowflake deliveries</div>
            <div className="metric-value tabular" data-testid="total-delivery-count">
              {state.deliveries.length}
            </div>
            <div className="metric-note" data-testid="rev3-dedup-note">
              {rev3Delivery
                ? `rev3 dupes blocked: ${rev3Delivery.duplicateAttemptsBlocked}`
                : pendingIntent
                  ? 'rev3 delivery pending retry'
                  : 'Baseline Q2 only'}
            </div>
          </div>
        </div>

        {/* Actionable Pending/Retryable Delivery Banner (persists cleanly across restarts) */}
        {pendingIntent && (
          <div
            className="callout callout-warn pending-banner"
            data-testid="pending-delivery-banner"
          >
            <div className="pending-banner-copy">
              <strong>
                Publication committed ({pendingIntent.jobId} ·{' '}
                {pendingIntent.containedCuKt.toFixed(1)} kt), destination delivery{' '}
                {pendingIntent.status}:
              </strong>{' '}
              <span className="mono">{pendingIntent.deliveryKey}</span>
              <div style={{ fontSize: 12, marginTop: 4 }}>
                Attempts: {pendingIntent.attemptCount}
                {pendingIntent.lastHttpStatus !== null
                  ? ` · Last HTTP ${pendingIntent.lastHttpStatus}`
                  : ''}
                {pendingIntent.lastError ? ` · ${pendingIntent.lastError}` : ''}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              data-testid="btn-retry-pending-delivery"
              onClick={() => void handleRetryDelivery(pendingIntent.deliveryKey)}
            >
              Retry Delivery ({pendingIntent.revisionId})
            </button>
          </div>
        )}

        <div className="action-row" style={{ marginBottom: feedback ? 12 : 0 }}>
          <button
            type="button"
            className="btn"
            disabled={busy}
            data-testid="btn-eval-rev1"
            onClick={() => void evaluateRev('rev1')}
          >
            1. Run rev1 (Baseline fails)
          </button>
          <button
            type="button"
            className={`btn ${!rev2Ver ? 'btn-primary' : ''}`}
            disabled={busy}
            data-testid="btn-eval-rev2"
            onClick={() => void evaluateRev('rev2')}
          >
            2. Run rev2 (Bad repair · 178 kt)
          </button>
          <button
            type="button"
            className="btn btn-danger-outline"
            disabled={busy || !rev2Ver}
            data-testid="btn-try-publish-rev2"
            onClick={() => void publishRev('rev2')}
          >
            Try Publish rev2
          </button>
          <button
            type="button"
            className={`btn ${rev2Ver && !rev3Ver ? 'btn-primary' : ''}`}
            disabled={busy}
            data-testid="btn-eval-rev3"
            onClick={() => void evaluateRev('rev3')}
          >
            3. Run rev3 (Corrected · 200 kt)
          </button>
          {pendingIntent ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              data-testid="btn-publish-rev3"
              onClick={() => void handleRetryDelivery(pendingIntent.deliveryKey)}
            >
              Retry Delivery ({pendingIntent.revisionId})
            </button>
          ) : (
            <button
              type="button"
              className={`btn ${rev3Ver?.verdict === 'PASSED' ? 'btn-primary' : ''}`}
              disabled={busy || (!rev3Published && rev3Ver?.verdict !== 'PASSED')}
              data-testid="btn-publish-rev3"
              onClick={() =>
                rev3Published
                  ? void handleRetryDelivery(undefined, 'rev3')
                  : void publishRev('rev3')
              }
            >
              {rev3Published ? 'Retry Delivery rev3 (Dedup)' : '4. Publish & Deliver rev3'}
            </button>
          )}
        </div>

        {feedback && (
          <div
            className={`callout ${
              feedback.kind === 'pass'
                ? 'callout-pass'
                : feedback.kind === 'fail'
                  ? 'callout-fail'
                  : 'callout-warn'
            }`}
            role="status"
            data-testid="repair-feedback"
          >
            {feedback.text}
          </div>
        )}
      </div>

      {/* Candidate Inspection: Ordinary DQ vs Semantic Gate + Source Table Evidence */}
      <div className="grid-2">
        <div
          className={`card lane-card ${
            activeVerification
              ? activeVerification.verdict === 'PASSED'
                ? 'lane-card--pass'
                : activeVerification.verdict === 'BLOCKED'
                  ? 'lane-card--fail'
                  : 'lane-card--warn'
              : 'lane-card--neutral'
          }`}
          data-testid="verification-checks-card"
        >
          <div className="card-header">
            <div>
              <div className="card-eyebrow">Ordinary DQ vs Semantic Gate</div>
              <h3 className="card-title">
                Gate Verdict ·{' '}
                <span className="mono">{activeVerification?.revisionId ?? selectedRev}</span>
              </h3>
              <p className="card-subtitle">
                {activeVerification
                  ? `Candidate job ${activeVerification.candidateJobId} on ${activeVerification.filingKey}`
                  : 'Run rev1, rev2, or rev3 above to inspect ordinary DQ vs. semantic gate checks.'}
              </p>
            </div>
            {activeVerification && (
              <span
                className={`badge ${
                  activeVerification.verdict === 'PASSED'
                    ? 'badge-pass'
                    : activeVerification.verdict === 'BLOCKED'
                      ? 'badge-fail'
                      : 'badge-warn'
                }`}
                data-testid="active-verdict-badge"
              >
                {activeVerification.verdict}
              </span>
            )}
          </div>

          <div className="action-row" style={{ marginBottom: 12 }}>
            {(['rev1', 'rev2', 'rev3'] as ParserRevisionId[]).map((rev) => {
              const v = latestByRev.get(rev);
              return (
                <button
                  key={rev}
                  type="button"
                  className={`btn btn-sm ${selectedRev === rev ? 'btn-primary' : ''}`}
                  onClick={() => setSelectedRev(rev)}
                >
                  {rev}
                  {v ? ` (${v.verdict})` : ''}
                </button>
              );
            })}
          </div>

          {activeVerification ? (
            <div className="section-stack">
              <div className="verdict-summary-bar">
                <span>
                  Ordinary DQ:{' '}
                  <strong
                    style={{
                      color: activeVerification.ordinaryDqPassed
                        ? 'var(--pass-ink)'
                        : 'var(--fail-ink)',
                    }}
                    data-testid="ordinary-dq-status"
                  >
                    {activeVerification.ordinaryDqPassed ? 'PASS' : 'FAIL'}
                  </strong>
                </span>
                <span>
                  Semantic Gate:{' '}
                  <strong
                    style={{
                      color: activeVerification.semanticGatePassed
                        ? 'var(--pass-ink)'
                        : 'var(--fail-ink)',
                    }}
                    data-testid="semantic-gate-status"
                  >
                    {activeVerification.semanticGatePassed ? 'PASS' : 'BLOCKED'}
                  </strong>
                </span>
                {activeVerification.extractedQ3Kt !== null && (
                  <span className="tabular">
                    Extracted Q3: <strong>{activeVerification.extractedQ3Kt.toFixed(1)} kt</strong>
                  </span>
                )}
              </div>

              <div className="check-list">
                {activeVerification.checks.map((c) => (
                  <div
                    className={`check-row ${c.passed ? 'check-row--pass' : 'check-row--fail'}`}
                    key={c.id}
                  >
                    <div className="check-row-head">
                      <strong>
                        {c.category === 'ordinary_dq' ? '[DQ] ' : '[Gate] '}
                        {c.label}
                      </strong>
                      <span className={`badge ${c.passed ? 'badge-pass' : 'badge-fail'}`}>
                        {c.passed ? 'PASS' : 'FAIL'}
                      </span>
                    </div>
                    <div className="check-row-meta">
                      Expected: {c.expected} · Actual: <strong>{c.actual}</strong>
                    </div>
                    <div className="check-row-meta">{c.detail}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="callout">
              Click <strong>2. Run rev2 (Bad repair · 178 kt)</strong> to see all 4 ordinary DQ
              checks pass while the Semantic Gate blocks promotion on source-column & comparative
              Q2 evidence.
            </div>
          )}
        </div>

        {/* Source Table Evidence + Code Diff */}
        <div
          className={`card lane-card ${
            activeVerification
              ? activeVerification.semanticGatePassed
                ? 'lane-card--pass'
                : 'lane-card--fail'
              : 'lane-card--copper'
          }`}
          data-testid="source-evidence-card"
        >
          <div className="card-header">
            <div>
              <div className="card-eyebrow">Source HTML Column Evidence</div>
              <h3 className="card-title">Source Table Evidence · ANDR_Q3_2026_v1</h3>
              <p className="card-subtitle">
                Payable Cu (kt) was inserted at column 3 ahead of Contained Cu (kt) at column 4.
              </p>
            </div>
            {activeVerification?.sourceCellCoordinate && (
              <span
                className={`badge ${
                  activeVerification.semanticGatePassed ? 'badge-pass' : 'badge-fail'
                }`}
                data-testid="source-column-badge"
              >
                {activeVerification.sourceCellCoordinate}
              </span>
            )}
          </div>

          <div className="table-wrap" style={{ marginBottom: 14 }}>
            <table>
              <thead>
                <tr>
                  {state.targetFiling.tableHeaders.map((h, idx) => {
                    const cls =
                      idx === highlightedColIdx
                        ? activeVerification?.semanticGatePassed
                          ? 'col-highlight-pass'
                          : 'col-highlight-fail'
                        : '';
                    return (
                      <th key={h} className={cls}>
                        {h}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {state.targetFiling.tableRows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {row.map((cell, cIdx) => {
                      const cls =
                        cIdx === highlightedColIdx
                          ? activeVerification?.semanticGatePassed
                            ? 'col-highlight-pass tabular'
                            : 'col-highlight-fail tabular'
                          : 'tabular';
                      return (
                        <td key={cIdx} className={cls}>
                          {cell}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="callout callout-accent" style={{ marginBottom: 12 }}>
            Frozen golden baseline (<span className="mono">ANDR_Q2_2026_v1</span>):{' '}
            <strong>192.0 kt</strong> from column <strong>"Contained Cu (kt)"</strong>. Any repair
            that mutates the unchanged comparative Q2 row (<span className="tabular">171.0 kt</span>{' '}
            vs. <span className="tabular">192.0 kt</span>) or shifts source column headers is
            quarantined.
          </div>

          <details className="disclosure" open>
            <summary>
              <span>Read-only parser diff ({activeRevisionSpec.label})</span>
              <span className="mono">{activeRevisionSpec.revisionId}.ts</span>
            </summary>
            <div className="disclosure-body">
              <pre className="code-block">{activeRevisionSpec.diffFromRev1}</pre>
            </div>
          </details>
        </div>
      </div>

      {/* Durable Publication Ledger, Delivery Intents & Mock Destination Delivery Log */}
      <details className="disclosure">
        <summary>
          <span>
            Durable publication ledger ({state.publicationLedger.length}), delivery intents (
            {state.deliveryIntents.length}) & mock deliveries ({state.deliveries.length})
          </span>
          <span className="mono">MOCK_SNOWFLAKE · deduplicated by delivery_key</span>
        </summary>
        <div className="disclosure-body section-stack">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Delivery Intent Key</th>
                  <th>Status</th>
                  <th>Attempts</th>
                  <th>Last HTTP / Error</th>
                </tr>
              </thead>
              <tbody>
                {state.deliveryIntents.map((intent) => (
                  <tr key={intent.intentId}>
                    <td className="mono">{intent.deliveryKey}</td>
                    <td>
                      <span
                        className={`badge ${
                          intent.status === 'DELIVERED' ? 'badge-pass' : 'badge-warn'
                        }`}
                      >
                        {intent.status}
                      </span>
                    </td>
                    <td className="tabular">{intent.attemptCount}</td>
                    <td>
                      {intent.lastHttpStatus ?? '—'}
                      {intent.lastError ? ` · ${intent.lastError}` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Delivery Key</th>
                  <th>Revision</th>
                  <th>Contained Cu</th>
                  <th>Duplicates blocked</th>
                  <th>Delivered at</th>
                </tr>
              </thead>
              <tbody>
                {state.deliveries.map((d) => (
                  <tr key={d.deliveryId}>
                    <td className="mono">{d.deliveryKey}</td>
                    <td className="mono">{d.revisionId}</td>
                    <td className="tabular">{d.containedCuKt.toFixed(1)} kt</td>
                    <td className="tabular">{d.duplicateAttemptsBlocked}</td>
                    <td className="mono">{d.deliveredAt}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Outcome</th>
                  <th>Revision</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {state.deliveryAudit.map((a) => (
                  <tr key={a.auditId}>
                    <td>
                      <span
                        className={`badge ${
                          a.outcome === 'DELIVERED'
                            ? 'badge-pass'
                            : a.outcome === 'DEDUPLICATED'
                              ? 'badge-accent'
                              : a.outcome === 'DELIVERY_FAILED_RETRYABLE'
                                ? 'badge-warn'
                                : a.outcome === 'LATE_FAILURE_IGNORED'
                                  ? 'badge-neutral'
                                  : 'badge-fail'
                        }`}
                      >
                        {a.outcome}
                      </span>
                    </td>
                    <td className="mono">{a.revisionId}</td>
                    <td>{a.detail}</td>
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
