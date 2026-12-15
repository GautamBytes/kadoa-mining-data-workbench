import React, { useState } from 'react';
import type { ParserRevisionId, RepairStateResponse } from '../../shared/types';
import { api, type PublishOrRetryResponse } from '../api';
import './repair.css';

const parserLabels = {
  rev1: 'Run baseline',
  rev2: 'Test repair',
  rev3: 'Test correction',
} satisfies Record<ParserRevisionId, string>;

interface Props {
  state: RepairStateResponse;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onUpdate: (next: RepairStateResponse) => void;
  onError: (msg: string | null) => void;
}

export const RepairDemo: React.FC<Props> = ({ state, busy, setBusy, onUpdate, onError }) => {
  const [selectedRev, setSelectedRev] = useState<ParserRevisionId>(state.verifications[0]?.revisionId ?? 'rev1');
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
    latestByRev.get(selectedRev) ?? null;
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
          ? 'Mock Snowflake is offline. Published data will wait for delivery.'
          : 'Mock Snowflake is back online. You can retry pending deliveries.',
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
    try {
      const res = await api.evaluateRepair(revisionId);
      setSelectedRev(revisionId);
      onUpdate(res.state);
      setFeedback(null);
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
            : `Published ${res.state.currentPublication.publishedContainedCuKt.toFixed(1)} kt and delivered it to mock Snowflake.`,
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
          text: `Server blocked publish of ${revisionId}. The published dataset is unchanged.`,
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

  const { targetFiling, goldenBaseline, currentPublication } = state;
  const expectedIndex = targetFiling.tableHeaders.indexOf(goldenBaseline.expectedColumnHeader);
  const periodIndex = targetFiling.tableHeaders.indexOf('Period');
  const q3Row = targetFiling.tableRows.find(row => row[periodIndex]?.includes(targetFiling.period));
  const expectedKt = Number(q3Row?.[expectedIndex]);
  const extractedKt = activeVerification?.extractedQ3Kt;
  const shortfall = extractedKt != null && expectedKt > extractedKt && expectedKt > 0
    ? Math.round((expectedKt - extractedKt) / expectedKt * 100)
    : null;
  const ordinary = activeVerification?.checks.filter(c => c.category === 'ordinary_dq') ?? [];
  const semantic = activeVerification?.checks.filter(c => c.category === 'semantic_gate') ?? [];
  const verdict = activeVerification?.verdict;
  const tone = verdict === 'PASSED' ? 'pass' : verdict === 'BLOCKED' ? 'fail' : 'warn';
  const nextRevision = rev3Ver ? null : rev2Ver ? 'rev3' : latestByRev.get('rev1') ? 'rev2' : 'rev1';

  return (
    <div className="section-stack repair" data-testid="repair-screen">
      <div className="scene-head">
        <div>
          <h2>Extraction review</h2>
          <p>Check that a parser repair still reads contained copper after a filing changes layout.</p>
        </div>
        <div className="rp-live">
          <span>Published · {rev3Published ? targetFiling.period : goldenBaseline.period}</span>
          <strong data-testid="published-cu-kt">{currentPublication.publishedContainedCuKt.toFixed(1)} kt</strong>
        </div>
      </div>
      <div className="rp-tools">
        <div className="action-row">
          {state.revisions.map(({ revisionId: id }) => (
            <button
              type="button"
              key={id}
              className={`btn ${nextRevision === id ? 'btn-primary' : ''}`}
              disabled={busy}
              data-testid={`btn-eval-${id}`}
              onClick={() => void evaluateRev(id)}
            >
              {parserLabels[id]}
            </button>
          ))}
        </div>
        <div className="action-row">
          <button
            type="button"
            className="btn"
            disabled={busy || !rev2Ver}
            data-testid="btn-try-publish-rev2"
            onClick={() => void publishRev('rev2')}
          >
            Try publishing repair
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
              className={`btn ${rev3Ver?.verdict === 'PASSED' && !rev3Published ? 'btn-primary' : ''}`}
              disabled={busy || (!rev3Published && rev3Ver?.verdict !== 'PASSED')}
              data-testid="btn-publish-rev3"
              onClick={() =>
                rev3Published
                  ? void handleRetryDelivery(undefined, 'rev3')
                  : void publishRev('rev3')
              }
            >
              {rev3Published ? 'Retry delivery' : 'Publish correction'}
            </button>
          )}
        </div>
      </div>
      <div className="rp-inspector">
        <section className="rp-sheet" data-testid="source-evidence-card">
          <div className="rp-title">
            <h3>
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <path d="M5 2h9l5 5v15H5zM14 2v6h5M8 12h8M8 16h6" />
              </svg>
              Andes Resources
            </h3>
            <div className="action-row">
              <a className="link-pill" href={targetFiling.htmlUrl} target="_blank" rel="noreferrer">HTML ↗</a>
              <a className="link-pill" href={targetFiling.pdfUrl} target="_blank" rel="noreferrer">PDF ↗</a>
            </div>
          </div>
          <p>Production report · {targetFiling.period}</p>
          <div className="table-wrap">
            <table aria-label="Andes Resources production report">
              <thead>
                <tr>
                  {targetFiling.tableHeaders.map((h, i) => (
                    <th key={h} className={i === highlightedColIdx ? 'rp-' + tone : ''}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {targetFiling.tableRows.map((row, i) => (
                  <tr key={i}>
                    {row.map((cell, j) => (
                      <td key={j} className={j === highlightedColIdx ? 'rp-' + tone : ''}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="rp-reference">
            {activeVerification?.sourceCellCoordinate && (
              <strong className={'rp-' + tone} data-testid="source-column-badge">
                {activeVerification.sourceCellCoordinate}
              </strong>
            )}
            <span>Q2 reference · {goldenBaseline.expectedContainedCuKt.toFixed(1)} kt of contained copper</span>
          </div>
        </section>
        <section className="rp-review" data-testid="verification-checks-card">
          <div className="rp-title">
            <h3>Verification · {selectedRev}</h3>
            {verdict && <span className={'badge badge-' + tone} data-testid="active-verdict-badge">{verdict}</span>}
          </div>
          <div className="rp-result" key={activeVerification?.verificationId} aria-live="polite">
            {extractedKt != null ? (
              <>
                <div className="rp-figure">
                  <strong>{extractedKt.toFixed(1)} kt</strong>
                  {shortfall !== null && <b className="rp-fail">{shortfall}% too low</b>}
                </div>
                <p>{shortfall !== null
                  ? `The parser read payable copper. The filing reports ${expectedKt.toFixed(1)} kt of contained copper.`
                  : activeVerification?.semanticGatePassed
                    ? 'The extracted value matches the contained copper column.'
                    : 'Review the source checks before publication.'}</p>
              </>
            ) : (
              <>
                <strong>{verdict ? 'Layout changed' : 'Awaiting extraction'}</strong>
                <p>{verdict
                  ? 'The parser expected four columns. The new report has five. Test the repair to continue.'
                  : 'Run the baseline to check how the parser handles the new payable copper column.'}</p>
              </>
            )}
          </div>
          <div className="rp-gate">
            <div>
              <b>Standard checks</b>
              {activeVerification && <strong className={activeVerification.ordinaryDqPassed ? 'rp-pass' : 'rp-fail'} data-testid="ordinary-dq-status">
                {activeVerification.ordinaryDqPassed ? 'PASS' : 'FAIL'}
              </strong>}
            </div>
            <span>{ordinary.length ? `${ordinary.filter(c => c.passed).length} of ${ordinary.length} passed · ` : ''}
              {verdict === 'FAILED_EXTRACT' ? 'Parser execution' : 'Presence, uniqueness, range and row count'}
            </span>
          </div>
          <div className="rp-gate">
            <div>
              <b>Source verification</b>
              {activeVerification && <strong className={activeVerification.semanticGatePassed ? 'rp-pass' : 'rp-fail'} data-testid="semantic-gate-status">
                {activeVerification.semanticGatePassed ? 'PASS' : 'BLOCKED'}
              </strong>}
            </div>
            <span>{semantic.length ? `${semantic.filter(c => c.passed).length} of ${semantic.length} passed · ` : ''}
              {verdict === 'FAILED_EXTRACT' ? 'No rows to verify' : 'Column name, Q2 comparison and replay'}
            </span>
          </div>
        </section>
      </div>
      {feedback && (
        <div className={'callout callout-' + feedback.kind} role="status" data-testid="repair-feedback">
          {feedback.text}
        </div>
      )}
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
      <details className="disclosure">
        <summary>Parser revisions and check details</summary>
        <div className="disclosure-body section-stack">
          <div className="action-row">
            {state.revisions.map(({ revisionId: rev }) => (
              <button type="button" key={rev} disabled={busy} aria-pressed={selectedRev === rev}
                className={'btn btn-sm' + (selectedRev === rev ? ' btn-primary' : '')}
                onClick={() => { setSelectedRev(rev); setFeedback(null); }}>
                {rev} · {latestByRev.get(rev)?.verdict ?? 'Not run'}
              </button>
            ))}
          </div>
          <strong>{activeRevisionSpec.label}</strong>
          <pre className="code-block">{activeRevisionSpec.diffFromRev1}</pre>
          {activeVerification && (
            <>
              <span className="mono">{activeVerification.candidateJobId} · {activeVerification.filingKey}</span>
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
            </>
          )}
        </div>
      </details>
      <div className="card">
        <div className="card-header">
          <h3 className="card-title">Publication and delivery</h3>
          <button
            type="button"
            className={`btn btn-sm ${state.mockDestinationOutage ? 'btn-danger-outline' : ''}`}
            disabled={busy}
            data-testid="btn-toggle-outage"
            onClick={() => void toggleOutage()}
          >
            {state.mockDestinationOutage ? '503 Outage · Restore connection' : 'Simulate outage (503)'}
          </button>
        </div>
        <div className="metric-strip">
          <div className="metric-box">
            <div className="metric-label">Published dataset job</div>
            <div className="metric-value mono" style={{ fontSize: 13 }} data-testid="published-job-id">
              {state.currentPublication.jobId}
            </div>
            <div className="metric-note">
              Pinned rev: <strong className="mono">{state.currentPublication.revisionId}</strong>
            </div>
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
                : 'Synced with mock Snowflake'}
            </div>
          </div>
          <div className="metric-box">
            <div className="metric-label">Repair deliveries (rev2)</div>
            <div
              className="metric-value tabular"
              style={{ color: 'var(--pass-ink)' }}
              data-testid="rev2-delivery-count"
            >
              {rev2Deliveries}
            </div>
            <div className="metric-note">Unverified data stays blocked</div>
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
      </div>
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
