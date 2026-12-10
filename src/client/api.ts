import type {
  DeliveryIntentRecord,
  ParserRevisionId,
  ReconciliationStateResponse,
  RepairStateResponse,
  RepairVerificationRecord,
  SavedSnapshotRecord,
  TriggerLane,
  TriggersStateResponse,
} from '../shared/types';

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    (err as Error & { status?: number; body?: unknown }).status = res.status;
    (err as Error & { status?: number; body?: unknown }).body = data;
    throw err;
  }
  return data;
}

export interface PublishOrRetryResponse {
  published?: boolean;
  deliveryStatus: 'DELIVERED' | 'DEDUPLICATED' | 'FAILED_RETRYABLE';
  retryable: boolean;
  error: string | null;
  deliveryIntent: DeliveryIntentRecord;
  deliveryOutcome: { status: 'DELIVERED' | 'DEDUPLICATED' } | null;
  state: RepairStateResponse;
}

export const api = {
  resetAll: () =>
    jsonFetch<{
      ok: boolean;
      triggers: TriggersStateResponse;
      repair: RepairStateResponse;
      reconciliation: ReconciliationStateResponse;
    }>('/api/reset', { method: 'POST' }),

  // Demo 1
  getTriggersState: () => jsonFetch<TriggersStateResponse>('/api/triggers/state'),
  runBaselineBurst: () =>
    jsonFetch<TriggersStateResponse>('/api/triggers/baseline-burst', { method: 'POST' }),
  runDurableBurst: () =>
    jsonFetch<TriggersStateResponse>('/api/triggers/durable-burst', { method: 'POST' }),
  restartWorkerAndDrain: () =>
    jsonFetch<TriggersStateResponse>('/api/triggers/restart-worker', { method: 'POST' }),
  replayTrigger: (lane: TriggerLane, filingKey: string) =>
    jsonFetch<{ deduplicated: boolean; state: TriggersStateResponse }>('/api/triggers/replay', {
      method: 'POST',
      body: JSON.stringify({ lane, filingKey }),
    }),
  runMidClaimCrash: () =>
    jsonFetch<{
      crashedWorkerId: string;
      crashedWorkerPid: number;
      recoveryWorkerId: string;
      recoveryWorkerPid: number;
      rowsAfterCrashBeforeRecovery: number;
      rowsAfterRecoveryAndReattempt: number;
      state: TriggersStateResponse;
    }>('/api/triggers/midclaim-crash', { method: 'POST' }),

  // Demo 2
  getRepairState: () => jsonFetch<RepairStateResponse>('/api/repair/state'),
  setDestinationOutage: (outageEnabled: boolean) =>
    jsonFetch<RepairStateResponse>('/api/repair/destination-outage', {
      method: 'POST',
      body: JSON.stringify({ outageEnabled }),
    }),
  evaluateRepair: (revisionId: ParserRevisionId) =>
    jsonFetch<{ verification: RepairVerificationRecord; state: RepairStateResponse }>(
      '/api/repair/evaluate',
      {
        method: 'POST',
        body: JSON.stringify({ revisionId }),
      }
    ),
  publishRepair: (revisionId: ParserRevisionId) =>
    jsonFetch<PublishOrRetryResponse>('/api/repair/publish', {
      method: 'POST',
      body: JSON.stringify({ revisionId }),
    }),
  retryRepairDelivery: (payload: { deliveryKey?: string; revisionId?: ParserRevisionId }) =>
    jsonFetch<PublishOrRetryResponse>('/api/repair/retry-delivery', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Demo 3
  getReconciliationState: (cutoffUtc?: string) =>
    jsonFetch<ReconciliationStateResponse>(
      cutoffUtc !== undefined
        ? `/api/reconciliation/state?cutoffUtc=${encodeURIComponent(cutoffUtc)}`
        : '/api/reconciliation/state'
    ),
  saveSnapshot: (label: string, cutoffUtc: string) =>
    jsonFetch<{ snapshot: SavedSnapshotRecord; state: ReconciliationStateResponse }>(
      '/api/reconciliation/snapshots',
      {
        method: 'POST',
        body: JSON.stringify({ label, cutoffUtc }),
      }
    ),
  ingestAmendment: () =>
    jsonFetch<{ ingested: boolean; state: ReconciliationStateResponse }>(
      '/api/reconciliation/amendment',
      { method: 'POST' }
    ),
  setRuleVersion: (ruleVersion: string) =>
    jsonFetch<ReconciliationStateResponse>('/api/reconciliation/rule', {
      method: 'POST',
      body: JSON.stringify({ ruleVersion }),
    }),
};
