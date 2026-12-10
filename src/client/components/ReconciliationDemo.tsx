import React, { useState } from 'react';
import type { ReconciliationStateResponse } from '../../shared/types';
import { api } from '../api';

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
      setNotice(
        `Saved pinned snapshot ${res.snapshot.snapshotId} at cutoff ${res.snapshot.cutoffUtc} under ${res.snapshot.ruleVersion} (${res.snapshot.status}).`
      );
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
      setNotice(
        'PMET_Q3_2026_v2 (80.0 kt equity → 200.0 kt implied) became verified/available at 2026-10-19T06:15:00Z. Latest is now RECONCILED (200.0 kt); October backtest and saved snapshot remain CONFLICT_WITHHELD.'
      );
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
        `Active reconciliation rule set to ${ruleVersion}. Previously saved snapshots stay strictly pinned to their original rule version and result.`
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const latest = state.latest;
  const octBacktest = state.octoberBacktest;
  const naive = state.naivePublishedComparison;

  return (
    <div className="section-stack" data-testid="reconciliation-screen">
      <div className="card">
        <div className="card-header">
          <div>
            <div className="card-eyebrow">03 · Datasets & Point-in-Time History</div>
            <h2 className="card-title">3 · Point-in-Time Dataset Reconciliation (Datasets)</h2>
            <p className="card-subtitle">
              Resolves Andes Resources (60%, 100% consolidated) and Pacific Metals (40%, equity
              share) to <span className="mono">{state.asset.assetId}</span>, withholds conflicting
              canonicals, and gates backtests strictly by <span className="mono">first_available_at</span>{' '}
              UTC cutoff.
            </p>
          </div>
          <div className="action-row">
            <label className="kv-line" style={{ alignItems: 'center', gap: 6 }}>
              <span>Active rule:</span>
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
          </div>
        </div>

        <div className="action-row" style={{ marginBottom: 14 }}>
          <button
            type="button"
            className={`btn ${state.savedSnapshots.length === 0 ? 'btn-primary' : ''}`}
            disabled={busy}
            data-testid="btn-save-october-snapshot"
            onClick={() => void handleSaveOctoberSnapshot()}
          >
            1. Save October Snapshot (2026-10-18 UTC)
          </button>
          <button
            type="button"
            className={`btn ${state.savedSnapshots.length > 0 && !state.amendmentAvailable ? 'btn-primary' : ''}`}
            disabled={busy || state.amendmentAvailable}
            data-testid="btn-ingest-amendment"
            onClick={() => void handleIngestAmendment()}
          >
            {state.amendmentAvailable
              ? 'PMET_Q3_2026_v2 Available (Oct 19 06:15 UTC)'
              : '2. Make Late Amendment Available (PMET v2)'}
          </button>
        </div>

        {notice && (
          <div className="callout callout-pass" style={{ marginBottom: 14 }} role="status">
            {notice}
          </div>
        )}

        {/* Three-Way Comparison: Raw Union vs Latest Reconciled vs Backtest Cutoff */}
        <div className="grid-3">
          <div className="card card-recessed lane-card lane-card--fail">
            <div className="card-header">
              <div>
                <div className="card-eyebrow">Naive Aggregation</div>
                <h3 className="card-title">Raw Template Union</h3>
              </div>
              <span className="badge badge-fail">Double-counted</span>
            </div>
            <div
              className="metric-value metric-value--hero tabular"
              style={{ color: 'var(--fail-ink)' }}
              data-testid="raw-union-kt"
            >
              {latest.rawUnionKt.toFixed(1)} kt
            </div>
            <p className="card-subtitle" style={{ marginTop: 8 }}>
              Naive <span className="mono">SUM(reported_kt)</span> adds ANDR 100% consolidated +
              PMET 40% equity (+{latest.doubleCountDeltaKt.toFixed(1)} kt inflated).
            </p>
          </div>

          <div
            className={`card card-elevated lane-card ${
              latest.status === 'RECONCILED' ? 'lane-card--pass' : 'lane-card--warn'
            }`}
            data-testid="latest-reconciled-card"
          >
            <div className="card-header">
              <div>
                <div className="card-eyebrow">Live Canonical View</div>
                <h3 className="card-title">Latest Dataset View</h3>
              </div>
              <span
                className={`badge ${
                  latest.status === 'RECONCILED' ? 'badge-pass' : 'badge-warn'
                }`}
                data-testid="latest-status-badge"
              >
                {latest.status}
              </span>
            </div>
            <div
              className="metric-value metric-value--hero tabular"
              style={{
                color: latest.status === 'RECONCILED' ? 'var(--pass-ink)' : 'var(--warn-ink)',
              }}
              data-testid="latest-canonical-kt"
            >
              {latest.canonical100PctKt !== null
                ? `${latest.canonical100PctKt.toFixed(1)} kt`
                : 'Withheld (NULL)'}
            </div>
            <p className="card-subtitle" style={{ marginTop: 8 }}>
              Comparable 100%: ANDR {latest.andrImplied100PctKt?.toFixed(1)} kt vs PMET{' '}
              {latest.pmetImplied100PctKt?.toFixed(1)} kt ({latest.discrepancyPct?.toFixed(2)}%
              delta · {latest.ruleVersion}).
            </p>
          </div>

          <div
            className={`card card-elevated lane-card ${
              octBacktest.status === 'RECONCILED' ? 'lane-card--pass' : 'lane-card--copper'
            }`}
            data-testid="october-backtest-card"
          >
            <div className="card-header">
              <div>
                <div className="card-eyebrow">Historical As-Of Cutoff</div>
                <h3 className="card-title">Backtest · As Of Oct 18 UTC</h3>
              </div>
              <span
                className={`badge ${
                  octBacktest.status === 'RECONCILED' ? 'badge-pass' : 'badge-warn'
                }`}
                data-testid="backtest-status-badge"
              >
                {octBacktest.status}
              </span>
            </div>
            <div
              className="metric-value metric-value--copper tabular"
              style={{ fontSize: 22 }}
              data-testid="backtest-canonical-kt"
            >
              {octBacktest.canonical100PctKt !== null
                ? `${octBacktest.canonical100PctKt.toFixed(1)} kt`
                : 'Withheld (200 vs 185 kt)'}
            </div>
            <p className="card-subtitle" style={{ marginTop: 8 }}>
              Strictly <span className="mono">first_available_at &lt;= 2026-10-18T23:59:59Z</span>.
              Excluded post-cutoff filings: <strong>{octBacktest.excludedAfterCutoff.length}</strong>
              .
            </p>
          </div>
        </div>

        {state.amendmentAvailable && (
          <div className="callout callout-accent" style={{ marginTop: 14 }} data-testid="lookahead-proof">
            <strong>Look-ahead prevention check:</strong>{' '}
            <span className="mono">PMET_Q3_2026_v2</span> has an earlier{' '}
            <span className="mono">source_published_at</span> (
            <span className="mono">2026-10-18T17:45:00Z</span>), so a naive filter on source
            publication date would leak <strong>{naive.status}</strong> (
            {naive.canonical100PctKt?.toFixed(1)} kt) into the Oct 18 backtest. Because the dataset
            first verified and made it available at{' '}
            <span className="mono">2026-10-19T06:15:00Z</span>, the true availability backtest stays{' '}
            <strong>{octBacktest.status}</strong> (200.0 kt vs. 185.0 kt implied).
          </div>
        )}
      </div>

      {/* Saved Pinned Snapshots */}
      <div className="card lane-card lane-card--copper" data-testid="saved-snapshots-card">
        <div className="card-header">
          <div>
            <div className="card-eyebrow">Immutable Point-in-Time Record</div>
            <h3 className="card-title">Pinned As-Of Snapshots ({state.savedSnapshots.length})</h3>
            <p className="card-subtitle">
              Each snapshot pins the UTC cutoff, reconciliation result, exact source evidence
              observations, and rule version hash.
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
            Click <strong>1. Save October Snapshot (2026-10-18 UTC)</strong> before making the late
            amendment available to pin the original conflict result, evidence, and rule version.
          </div>
        )}
      </div>

      {/* Append-Only Observations Table with All Three Distinct Timestamps */}
      <div className="card">
        <div className="card-header">
          <div>
            <div className="card-eyebrow">Bitemporal Lineage</div>
            <h3 className="card-title">
              Append-Only Source Observations ({state.allObservations.length})
            </h3>
            <p className="card-subtitle">
              All raw issuer disclosures remain preserved with distinct source publication,
              ingestion, and first verified availability timestamps.
            </p>
          </div>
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
