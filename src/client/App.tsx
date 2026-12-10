import React, { useEffect, useState } from 'react';
import type {
  ReconciliationStateResponse,
  RepairStateResponse,
  TriggersStateResponse,
} from '../shared/types';
import { api } from './api';
import { ReconciliationDemo } from './components/ReconciliationDemo';
import { RepairDemo } from './components/RepairDemo';
import { TriggersDemo } from './components/TriggersDemo';

type TabId = 'triggers' | 'repair' | 'reconciliation';

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>('triggers');
  const [triggersState, setTriggersState] = useState<TriggersStateResponse | null>(null);
  const [repairState, setRepairState] = useState<RepairStateResponse | null>(null);
  const [reconState, setReconState] = useState<ReconciliationStateResponse | null>(null);
  const [resetNonce, setResetNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadAll() {
    try {
      const [t, r, rec] = await Promise.all([
        api.getTriggersState(),
        api.getRepairState(),
        api.getReconciliationState(),
      ]);
      setTriggersState(t);
      setRepairState(r);
      setReconState(rec);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function handleReset() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.resetAll();
      setTriggersState(res.triggers);
      setRepairState(res.repair);
      setReconState(res.reconciliation);
      setResetNonce((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-group">
          <span className="brand-mark" aria-hidden="true">
            K
          </span>
          <h1 className="brand-title">Kadoa-Inspired Mining Data Workbench</h1>
          <span className="proto-pill">
            Independent prototype · synthetic filings & mock destinations
          </span>
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            data-testid="btn-reset-demo"
            onClick={() => void handleReset()}
          >
            Reset Demo
          </button>
        </div>
      </header>

      <div className="context-strip">
        <div>
          <strong>Shared Cordillera Fixture:</strong>{' '}
          <span className="mono copper-key">MINE_CL_CORDILLERA</span> · Andes Resources (60%, 100%
          consolidated) · Pacific Metals (40%, equity share) · 1 late amendment
        </div>
        <div className="mono">SQLite WAL · Loopback IR & Mock Snowflake</div>
      </div>

      <nav className="tabs" role="tablist" aria-label="Workbench demos">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'triggers'}
          className="tab-btn"
          data-testid="tab-triggers"
          onClick={() => setActiveTab('triggers')}
        >
          <span>1 · Durable Triggers</span>
          <span className="tab-tag">Lead</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'repair'}
          className="tab-btn"
          data-testid="tab-repair"
          onClick={() => setActiveTab('repair')}
        >
          <span>2 · Repair Verification</span>
          <span className="tab-tag">Pipelines</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'reconciliation'}
          className="tab-btn"
          data-testid="tab-reconciliation"
          onClick={() => setActiveTab('reconciliation')}
        >
          <span>3 · Point-in-Time Reconciliation</span>
          <span className="tab-tag">Datasets</span>
        </button>
      </nav>

      {error && (
        <div className="banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <main>
        {activeTab === 'triggers' && triggersState && (
          <TriggersDemo
            key={`triggers-${resetNonce}`}
            state={triggersState}
            busy={busy}
            setBusy={setBusy}
            onUpdate={setTriggersState}
            onError={setError}
          />
        )}
        {activeTab === 'repair' && repairState && (
          <RepairDemo
            key={`repair-${resetNonce}`}
            state={repairState}
            busy={busy}
            setBusy={setBusy}
            onUpdate={setRepairState}
            onError={setError}
          />
        )}
        {activeTab === 'reconciliation' && reconState && (
          <ReconciliationDemo
            key={`recon-${resetNonce}`}
            state={reconState}
            busy={busy}
            setBusy={setBusy}
            onUpdate={setReconState}
            onError={setError}
          />
        )}
        {(!triggersState || !repairState || !reconState) && !error && (
          <div className="card">Loading Cordillera workbench state…</div>
        )}
      </main>
    </div>
  );
};
