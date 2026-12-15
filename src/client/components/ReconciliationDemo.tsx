import React, { useState } from 'react';
import type { ReconciliationStateResponse } from '../../shared/types';
import { api } from '../api';
import './reconciliation.css';

interface Props {
  state: ReconciliationStateResponse;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onUpdate: (next: ReconciliationStateResponse) => void;
  onError: (msg: string | null) => void;
}

export const ReconciliationDemo: React.FC<Props> = ({
  state,
  busy,
  setBusy,
  onUpdate,
  onError,
}) => {
  const [period, setPeriod] = useState<'octoberBacktest' | 'latest'>('latest');
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string | null>(null);

  const activeSnapshot =
    state.savedSnapshots.find((s) => s.snapshotId === selectedSnapshotId) ??
    state.savedSnapshots[0] ??
    null;

  async function handleSaveOctoberSnapshot() {
    setBusy(true);
    onError(null);
    setNotice(null);
    try {
      const res = await api.saveSnapshot(
        'October 18, 2026 UTC Backtest Snapshot',
        state.defaultOctoberCutoffUtc
      );
      onUpdate(res.state);
      setSelectedSnapshotId(res.snapshot.snapshotId);
      setPeriod('octoberBacktest');
      setNotice('October 18 snapshot saved with its original filings and rule.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleIngestAmendment() {
    setBusy(true);
    onError(null);
    setNotice(null);
    try {
      const res = await api.ingestAmendment();
      onUpdate(res.state);
      setPeriod('latest');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRuleChange(ruleVersion: string) {
    setBusy(true);
    onError(null);
    setNotice(null);
    try {
      const next = await api.setRuleVersion(ruleVersion);
      onUpdate(next);
      setNotice(
        `Now using ${ruleVersion}. Saved snapshots retain their original rules.`
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const view = state[period];
  const total = view.canonical100PctKt;
  const amendment = state.latest.evidence.find((row) => row.issuerCode === 'PMET');
  const original = state.octoberBacktest.evidence.find((row) => row.issuerCode === 'PMET');
  const excludedCount = state.octoberBacktest.excludedAfterCutoff.length;
  const historical = period === 'octoberBacktest';

  return (
    <div className="section-stack recon" data-testid="reconciliation-screen">
      <div className="scene-head">
        <div>
          <h2>Production reconciliation</h2>
          <p>Compare two filings for the same mine without counting the partner’s share twice.</p>
        </div>
        <div className="action-row">
          <button
            type="button"
            className={`btn ${!activeSnapshot ? 'btn-primary' : ''}`}
            disabled={busy}
            data-testid="btn-save-october-snapshot"
            onClick={() => void handleSaveOctoberSnapshot()}
          >
            Save Oct 18 snapshot
          </button>
          <button
            type="button"
            className={`btn ${activeSnapshot && !state.amendmentAvailable ? 'btn-primary' : ''}`}
            disabled={busy || state.amendmentAvailable}
            data-testid="btn-ingest-amendment"
            onClick={() => void handleIngestAmendment()}
          >
            {state.amendmentAvailable ? 'Amendment applied' : 'Apply amendment'}
          </button>
        </div>
      </div>

      <section className="recon-panel">
        <div className="recon-timeline" role="group" aria-label="View available filings by date">
          {(['octoberBacktest', 'latest'] as const).map((key) => {
            const data = state[key];
            const past = key === 'octoberBacktest';
            return (
              <button
                type="button"
                key={key}
                aria-pressed={period === key}
                data-testid={past ? 'october-backtest-card' : 'latest-reconciled-card'}
                onClick={() => { setPeriod(key); setNotice(null); }}
              >
                <span className="recon-stop" />
                <span className="recon-date">
                  <strong>{past ? 'Oct 18' : state.amendmentAvailable ? 'Oct 19' : 'Latest'}</strong>
                  <span>{past ? '23:59 UTC' : state.amendmentAvailable ? '06:15 UTC · Latest' : 'Original filings'}</span>
                </span>
                <span className="recon-event">
                  {past ? 'Backtest cutoff' : state.amendmentAvailable ? 'Revised production' : 'Awaiting amendment'}
                </span>
                <span className={`badge ${data.status === 'RECONCILED' ? 'badge-pass' : 'badge-warn'}`}>
                  {data.status === 'RECONCILED' ? 'Reconciled' : 'Withheld'}
                </span>
              </button>
            );
          })}
        </div>
        <div className="recon-layout">
          <div className="recon-mine">
            <div className="recon-title">
              <h3>{view.assetName}</h3>
              <span>{view.period} · Copper</span>
            </div>
            <div className="recon-shares" aria-label="Mine ownership">
              {view.evidence.map((row) => (
                <div key={row.issuerCode} data-issuer={row.issuerCode} style={{flex: row.ownershipPct}}>
                  <span>{row.issuerName}</span>
                  <strong>{row.ownershipPct}%</strong>
                </div>
              ))}
            </div>
            <div className="recon-table">
              <div className="recon-row recon-legend"><span>Filing</span><span>Reported</span><span>Whole mine</span></div>
              {view.evidence.map((row) => (
                <div key={row.issuerCode} className="recon-row">
                  <div>
                    <strong>{row.issuerName}</strong>
                    <span>{row.reportingBasis === 'EQUITY_SHARE' ? row.ownershipPct + '% equity share' : '100% consolidated'}</span>
                  </div>
                  <div>
                    <strong>{row.reportedKt.toFixed(1)} kt</strong>
                    <span>{row.reportingBasis === 'EQUITY_SHARE' ? '÷ ' + row.ownershipPct + '%' : 'Already at 100%'}</span>
                  </div>
                  <strong key={row.obsId} className="recon-figure">{row.implied100PctKt.toFixed(1)} kt</strong>
                </div>
              ))}
            </div>
          </div>
          <div className="recon-result" aria-live="polite">
            <div>Mine production · {historical ? 'Oct 18 cutoff' : 'Latest'}</div>
            <strong
              className="recon-figure"
              key={period + view.status}
              data-testid={historical ? 'backtest-canonical-kt' : 'latest-canonical-kt'}
              style={{ color: total === null ? 'var(--warn-ink)' : 'var(--pass-ink)' }}
            >
              {total === null ? 'Withheld' : total.toFixed(1) + ' kt'}
            </strong>
            <p>
              {total === null
                ? `The filings disagree by ${view.discrepancyPct?.toFixed(1)}%, above the ${view.tolerancePct}% limit.`
                : view.discrepancyPct === 0
                  ? 'Both filings agree when converted to total mine production.'
                  : `The ${view.discrepancyPct}% gap is within the ${view.tolerancePct}% limit. The result averages both estimates.`}
            </p>
            <div className="recon-sum">
              <span>Adding both filings</span>
              <strong data-testid="raw-union-kt">{view.rawUnionKt.toFixed(1)} kt</strong>
            </div>
            {total !== null && total > 0 ? (
              <div className="recon-delta">
                <span>Overstatement avoided</span>
                <strong>{((view.rawUnionKt - total) * 100 / total).toFixed(0)}%</strong>
              </div>
            ) : <div className="recon-reason">Andes already includes Pacific’s share.</div>}
          </div>
        </div>
        <div className="recon-note" role="status">
          <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>
          </svg>
          {notice || (state.amendmentAvailable
            ? <span data-testid="lookahead-proof">
                Pacific revised {original?.reportedKt} kt to {amendment?.reportedKt} kt. The correction was published Oct 18 but first available Oct 19, so the Oct 18 view excludes it.
              </span>
            : 'Save the Oct 18 result, then apply the late amendment to compare what was known on each date.')}
        </div>
      </section>

      <div className="recon-rules">
        <label>Reconciliation rule
          <select
            aria-label="Active reconciliation rule version"
            data-testid="select-rule-version"
            className="select-input"
            value={state.activeRuleVersion}
            disabled={busy}
            onChange={(e) => void handleRuleChange(e.target.value)}
          >
            {state.rules.map((r) => (
              <option key={r.ruleVersion} value={r.ruleVersion}>
                {r.ruleVersion} (±{r.tolerancePct.toFixed(1)}%)
              </option>
            ))}
          </select>
        </label>
        <span>Oct 18 cutoff · {excludedCount} later {excludedCount === 1 ? 'filing' : 'filings'} excluded</span>
      </div>

      {/* Saved Pinned Snapshots */}
      <div className="card lane-card lane-card--copper" data-testid="saved-snapshots-card">
        <div className="card-header">
          <div>
            <h3 className="card-title">Saved snapshots ({state.savedSnapshots.length})</h3>
            <p className="card-subtitle">
              Each snapshot preserves the cutoff, source filings, result and rule in effect at the time.
            </p>
          </div>
        </div>

        {activeSnapshot ? (
          <div className="section-stack">
            <div className="action-row">
              {state.savedSnapshots.map((s) => (
                <button
                  key={s.snapshotId}
                  type="button"
                  className={`btn btn-sm ${
                    activeSnapshot.snapshotId === s.snapshotId ? 'btn-primary' : ''
                  }`}
                  onClick={() => setSelectedSnapshotId(s.snapshotId)}
                >
                  {s.label} ({s.ruleVersion})
                </button>
              ))}
            </div>

            <div className="metric-strip">
              <div className="metric-box metric-box--copper">
                <div className="metric-label">Pinned status</div>
                <div
                  className="metric-value"
                  style={{
                    fontSize: 16,
                    color:
                      activeSnapshot.status === 'RECONCILED'
                        ? 'var(--pass-ink)'
                        : 'var(--warn-ink)',
                  }}
                  data-testid="snapshot-pinned-status"
                >
                  {activeSnapshot.status}
                </div>
                <div className="metric-note">
                  Canonical:{' '}
                  {activeSnapshot.canonical100PctKt !== null
                    ? `${activeSnapshot.canonical100PctKt.toFixed(1)} kt`
                    : 'NULL (withheld)'}
                </div>
              </div>
              <div className="metric-box">
                <div className="metric-label">Comparable 100% basis</div>
                <div className="metric-value tabular" style={{ fontSize: 16 }} data-testid="snapshot-comparable">
                  {activeSnapshot.andrImplied100PctKt?.toFixed(1)} vs{' '}
                  {activeSnapshot.pmetImplied100PctKt?.toFixed(1)} kt
                </div>
                <div className="metric-note">
                  Variance: {activeSnapshot.discrepancyPct?.toFixed(2)}%
                </div>
              </div>
              <div className="metric-box">
                <div className="metric-label">Pinned rule version</div>
                <div className="metric-value mono" style={{ fontSize: 14 }} data-testid="snapshot-rule-version">
                  {activeSnapshot.ruleVersion}
                </div>
                <div className="metric-note">Tolerance ±{activeSnapshot.tolerancePct.toFixed(1)}%</div>
              </div>
              <div className="metric-box">
                <div className="metric-label">Cutoff & snapshot hash</div>
                <div className="metric-value mono" style={{ fontSize: 12 }}>
                  {activeSnapshot.cutoffUtc}
                </div>
                <div className="metric-note mono" data-testid="snapshot-hash">
                  sha256 {activeSnapshot.snapshotHash.slice(0, 14)}…
                </div>
              </div>
            </div>

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Pinned Evidence Filing</th>
                    <th>Reported</th>
                    <th>Implied 100%</th>
                    <th>First Available (UTC)</th>
                    <th>Doc Hash</th>
                  </tr>
                </thead>
                <tbody>
                  {activeSnapshot.evidence.map((e) => (
                    <tr key={e.obsId}>
                      <td className="mono">{e.filingKey}</td>
                      <td className="tabular">
                        {e.reportedKt.toFixed(1)} kt ({e.reportingBasis})
                      </td>
                      <td className="tabular">{e.implied100PctKt.toFixed(1)} kt</td>
                      <td className="mono">{e.firstAvailableAt}</td>
                      <td className="mono">{e.docHash.slice(0, 12)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="callout">
            Choose <strong>Save Oct 18 snapshot</strong> to preserve the original evidence.
          </div>
        )}
      </div>

      {/* Append-Only Observations Table with All Three Distinct Timestamps */}
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title">
              Filing history ({state.allObservations.length})
            </h3>
            <p className="card-subtitle">
              Publication, ingestion and verification times are recorded separately for every filing.
              {state.amendmentAvailable && (
                <> Filtering by publication date alone would have shown {state.naivePublishedComparison.canonical100PctKt?.toFixed(1)} kt on Oct 18, before the correction was available.</>
              )}
            </p>
          </div>
        </div>

        <div className="action-row recon-status">
          Oct 18 <span className="badge" data-testid="backtest-status-badge">{state.octoberBacktest.status}</span>
          Latest <span className="badge" data-testid="latest-status-badge">{state.latest.status}</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Filing</th>
                <th>Issuer · Alias</th>
                <th>Reported → Implied 100%</th>
                <th>Source Published</th>
                <th>Ingested</th>
                <th>First Available</th>
                <th>Evidence</th>
              </tr>
            </thead>
            <tbody>
              {state.allObservations.map((o) => (
                <tr key={o.obsId}>
                  <td className="mono">{o.filingKey}</td>
                  <td>
                    <strong>{o.issuerCode}</strong> ({o.ownershipPct}%) · {o.assetAlias}
                  </td>
                  <td className="tabular">
                    {o.reportedKt.toFixed(1)} kt → <strong>{o.implied100PctKt.toFixed(1)} kt</strong>
                  </td>
                  <td className="mono">{o.sourcePublishedAt}</td>
                  <td className="mono">{o.ingestedAt}</td>
                  <td className="mono">{o.firstAvailableAt}</td>
                  <td>
                    <div className="action-row">
                      <a className="link-pill" href={o.htmlUrl} target="_blank" rel="noreferrer">
                        HTML
                      </a>
                      <a className="link-pill" href={o.pdfUrl} target="_blank" rel="noreferrer">
                        PDF
                      </a>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
