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

const views = [
  { id: 'triggers', title: 'Monitors', icon: 'M2 12h5l3-8 4 16 3-8h5' },
  { id: 'repair', title: 'Pipelines', icon: 'M3 4h6v6H3zM15 14h6v6h-6zM9 7h5q4 0 4 4v3M6 10v3q0 4 4 4h5' },
  { id: 'reconciliation', title: 'Datasets', icon: 'M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4' },
] as const;

type TabId = (typeof views)[number]['id'];

function currentView(): TabId {
  return views.find(view => '#' + view.title.toLowerCase() === location.hash)?.id ?? 'triggers';
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>(currentView);
  const [dark, setDark] = useState(false);

  useEffect(() => {
    function syncView() {
      setActiveTab(currentView());
      window.scrollTo(0, 0);
    }
    window.addEventListener('hashchange', syncView);
    return () => window.removeEventListener('hashchange', syncView);
  }, []);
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
    <div className="app-shell" data-theme={dark ? 'dark' : 'light'}>
      <header className="topbar">
        <div className="mast">
          <div className="brand-group">
            <svg width="40" height="34" viewBox="0 0 40 34" fill="none" aria-hidden="true">
              <path fill="var(--copper)" d="M1 29 14 6l4 7-9 16zm12 0L27 4l12 25h-8l-4-9-5 9z"/>
            </svg>
            <div>
              <h1>Cordillera</h1>
              <span>Mining data workbench</span>
            </div>
          </div>
          <nav className="tabs" aria-label="Workbench">
            {views.map(({ id, title, icon }) => (
              <a key={id} data-testid={`tab-${id}`} className="tab-btn"
                aria-current={activeTab === id ? 'page' : undefined}
                href={`#${title.toLowerCase()}`}>
                <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true">
                  <path d={icon} />
                </svg>
                {title}
              </a>
            ))}
          </nav>
          <div className="topbar-actions">
            <button className="theme-switch" type="button" onClick={() => setDark(!dark)}
              aria-label={dark ? 'Use light theme' : 'Use dark theme'}>
              <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true">
                {dark ? <><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/></>
                      : <path d="M21 13a9 9 0 1 1-10-10 8 8 0 0 0 10 10Z"/>}
              </svg>
            </button>
            <button type="button" className="btn btn-sm" disabled={busy}
              data-testid="btn-reset-demo" onClick={() => void handleReset()}>
              <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 4v6h6M3 10a9 9 0 1 1 2 8"/>
              </svg>
              Reset demo
            </button>
          </div>
        </div>
      </header>

      {error && (
        <div className="banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <main aria-busy={busy}>
        <div className="site-note">Independent Kadoa prototype <span>·</span> Synthetic filings &amp; simulated delivery</div>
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
