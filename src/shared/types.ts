export type IssuerCode = 'ANDR' | 'PMET';
export type ReportingBasis = 'CONSOLIDATED_100' | 'EQUITY_SHARE';

export interface SourceAnchor {
  document: string;
  page: number;
  table: string;
  row: number;
  columnHeader: string;
  footnoteRef: string;
}

export interface FixtureManifestEntry {
  key: string;
  filingId: string;
  docRevision: string;
  issuerCode: IssuerCode;
  issuerName: string;
  assetAlias: string;
  canonicalAssetId: string;
  period: string;
  fiscalLabel: string;
  ownershipPct: number;
  reportingBasis: ReportingBasis;
  sourcePublishedAt: string;
  ingestedAt: string;
  firstAvailableAt: string;
  title: string;
  layoutVariant: 'baseline_4col' | 'shifted_5col' | 'pmet_equity';
  htmlFile: string;
  htmlBytes: number;
  htmlSha256: string;
  pdfFile: string;
  pdfBytes: number;
  pdfSha256: string;
  sourceAnchor: SourceAnchor;
}

export interface FixtureManifest {
  asset: {
    assetId: string;
    name: string;
    region: string;
    commodity: string;
  };
  issuers: Array<{
    issuerCode: IssuerCode;
    name: string;
    ownershipPct: number;
    reportingBasis: ReportingBasis;
    fiscalCalendar: string;
  }>;
  filings: FixtureManifestEntry[];
}

// ============================================================
// Demo 1: Durable Workflow Triggers
// ============================================================
export type TriggerLane = 'baseline_skip' | 'durable_outbox' | 'midclaim_recovery';
export type TriggerStatus = 'QUEUED' | 'CLAIMED' | 'COMPLETED' | 'SKIPPED_TARGET_BUSY';

export interface ArchivedFilingRecord {
  archiveId: string;
  filingId: string;
  docRevision: string;
  docHash: string;
  pdfHash: string;
  htmlBytes: number;
  pdfBytes: number;
  storagePath: string;
  sourceUrl: string;
  archivedAt: string;
}

export interface TriggerOutboxRecord {
  triggerId: string;
  lane: TriggerLane;
  idempotencyKey: string;
  filingId: string;
  docRevision: string;
  docHash: string;
  archiveId: string;
  status: TriggerStatus;
  attemptCount: number;
  replayCount: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  skipReason: string | null;
  createdAt: string;
  claimedAt: string | null;
  completedAt: string | null;
}

export interface ExtractionResultRecord {
  resultId: string;
  lane: TriggerLane;
  triggerId: string;
  filingId: string;
  docRevision: string;
  docHash: string;
  archiveId: string;
  issuerCode: IssuerCode;
  assetName: string;
  period: string;
  extractedKt: number;
  reportingBasis: ReportingBasis;
  workerInstanceId: string;
  workerPid: number;
  attemptNumber: number;
  hashVerified: boolean;
  committedAt: string;
}

export interface WorkerLifecycleRecord {
  workerInstanceId: string;
  pid: number;
  status: 'RUNNING' | 'STOPPED' | 'CRASHED_AFTER_CLAIM';
  startedAt: string;
  stoppedAt: string | null;
  reason: string | null;
}

export interface TriggerAuditEvent {
  eventId: number;
  lane: TriggerLane;
  kind: string;
  filingKey: string;
  detail: string;
  createdAt: string;
}

export interface TriggersStateResponse {
  activeWorker: WorkerLifecycleRecord | null;
  workerHistory: WorkerLifecycleRecord[];
  archives: ArchivedFilingRecord[];
  lanes: Record<
    TriggerLane,
    {
      triggers: TriggerOutboxRecord[];
      results: ExtractionResultRecord[];
      audit: TriggerAuditEvent[];
      summary: {
        publishedCount: number;
        queuedCount: number;
        claimedCount: number;
        completedCount: number;
        skippedCount: number;
        committedResultsCount: number;
        uniqueFilingRevisionsCount: number;
        deduplicatedReplays: number;
      };
    }
  >;
}

// ============================================================
// Demo 2: Repair Verification Gate
// ============================================================
export type ParserRevisionId = 'rev1' | 'rev2' | 'rev3';

export interface CheckResult {
  id: string;
  label: string;
  category: 'ordinary_dq' | 'semantic_gate';
  passed: boolean;
  expected: string;
  actual: string;
  detail: string;
}

export interface ExtractedCandidateRow {
  asset: string;
  period: string;
  containedCuKt: number;
  sourceColumnIndex: number;
  sourceColumnHeader: string;
  tableRowNumber: number;
  basisText: string;
}

export interface RepairVerificationRecord {
  verificationId: string;
  revisionId: ParserRevisionId;
  revisionLabel: string;
  candidateJobId: string;
  filingKey: string;
  docHash: string;
  extractError: string | null;
  extractedQ3Kt: number | null;
  extractedComparativeQ2Kt: number | null;
  extractedColumnHeader: string | null;
  sourceCellCoordinate: string | null;
  ordinaryDqPassed: boolean;
  semanticGatePassed: boolean;
  verdict: 'FAILED_EXTRACT' | 'BLOCKED' | 'PASSED';
  checks: CheckResult[];
  rows: ExtractedCandidateRow[];
  evaluatedAt: string;
}

export interface PublicationRecord {
  publicationId: string;
  workflowId: string;
  jobId: string;
  revisionId: ParserRevisionId;
  filingKey: string;
  publishedContainedCuKt: number;
  sourceColumnHeader: string;
  verificationId: string | null;
  publishedAt: string;
}

export type DeliveryIntentStatus = 'PENDING' | 'FAILED_RETRYABLE' | 'DELIVERED';

export interface DeliveryIntentRecord {
  intentId: string;
  deliveryKey: string;
  publicationId: string;
  destination: 'MOCK_SNOWFLAKE' | 'MOCK_WEBHOOK';
  workflowId: string;
  jobId: string;
  revisionId: ParserRevisionId;
  containedCuKt: number;
  rowCount: number;
  status: DeliveryIntentStatus;
  attemptCount: number;
  lastHttpStatus: number | null;
  lastError: string | null;
  createdAt: string;
  lastAttemptAt: string | null;
  deliveredAt: string | null;
}

export interface MockDestinationDelivery {
  deliveryId: string;
  deliveryKey: string;
  destination: 'MOCK_SNOWFLAKE' | 'MOCK_WEBHOOK';
  workflowId: string;
  jobId: string;
  revisionId: ParserRevisionId;
  containedCuKt: number;
  rowCount: number;
  duplicateAttemptsBlocked: number;
  deliveredAt: string;
}

export interface RepairStateResponse {
  workflowId: string;
  mockDestinationOutage: boolean;
  goldenBaseline: {
    filingKey: string;
    period: string;
    expectedContainedCuKt: number;
    expectedColumnHeader: string;
    docHash: string;
    htmlUrl: string;
    pdfUrl: string;
  };
  targetFiling: {
    filingKey: string;
    period: string;
    docHash: string;
    htmlUrl: string;
    pdfUrl: string;
    tableHeaders: string[];
    tableRows: string[][];
  };
  revisions: Array<{
    revisionId: ParserRevisionId;
    label: string;
    description: string;
    code: string;
    diffFromRev1: string;
  }>;
  currentPublication: PublicationRecord;
  publicationLedger: PublicationRecord[];
  verifications: RepairVerificationRecord[];
  deliveryIntents: DeliveryIntentRecord[];
  pendingDeliveryIntents: DeliveryIntentRecord[];
  deliveries: MockDestinationDelivery[];
  deliveryAudit: Array<{
    auditId: number;
    deliveryKey: string;
    revisionId: string;
    outcome:
      | 'DELIVERED'
      | 'DEDUPLICATED'
      | 'BLOCKED_UNVERIFIED'
      | 'DELIVERY_FAILED_RETRYABLE'
      | 'LATE_FAILURE_IGNORED';
    detail: string;
    createdAt: string;
  }>;
}

// ============================================================
// Demo 3: Point-in-Time Dataset Reconciliation
// ============================================================
export interface ReconciliationRuleRecord {
  ruleVersion: string;
  tolerancePct: number;
  conflictPolicy: 'WITHHOLD_CANONICAL';
  availabilitySemantics: 'FIRST_AVAILABLE_AT_LTE_CUTOFF';
  description: string;
  createdAt: string;
}

export interface SourceObservationRecord {
  obsId: string;
  assetId: string;
  assetAlias: string;
  issuerCode: IssuerCode;
  issuerName: string;
  period: string;
  filingId: string;
  docRevision: string;
  filingKey: string;
  docHash: string;
  reportedKt: number;
  ownershipPct: number;
  reportingBasis: ReportingBasis;
  implied100PctKt: number;
  sourcePublishedAt: string;
  ingestedAt: string;
  firstAvailableAt: string;
  sourceAnchor: SourceAnchor;
  htmlUrl: string;
  pdfUrl: string;
}

export interface ReconciliationEvaluation {
  mode: 'LATEST' | 'AS_OF_AVAILABLE' | 'NAIVE_SOURCE_PUBLISHED_DIAGNOSTIC';
  cutoffUtc: string | null;
  ruleVersion: string;
  tolerancePct: number;
  assetId: string;
  assetName: string;
  period: string;
  rawUnionKt: number;
  doubleCountDeltaKt: number;
  status: 'RECONCILED' | 'CONFLICT_WITHHELD';
  canonical100PctKt: number | null;
  andrImplied100PctKt: number | null;
  pmetImplied100PctKt: number | null;
  discrepancyPct: number | null;
  andrEquityKt: number | null;
  pmetEquityKt: number | null;
  explanation: string;
  evidence: SourceObservationRecord[];
  excludedAfterCutoff: SourceObservationRecord[];
}

export interface SavedSnapshotRecord {
  snapshotId: string;
  label: string;
  cutoffUtc: string;
  ruleVersion: string;
  tolerancePct: number;
  conflictPolicy: string;
  assetId: string;
  period: string;
  status: 'RECONCILED' | 'CONFLICT_WITHHELD';
  canonical100PctKt: number | null;
  rawUnionKt: number;
  andrImplied100PctKt: number | null;
  pmetImplied100PctKt: number | null;
  discrepancyPct: number | null;
  evidence: SourceObservationRecord[];
  snapshotHash: string;
  createdAt: string;
}

export interface ReconciliationStateResponse {
  asset: {
    assetId: string;
    name: string;
    region: string;
    period: string;
  };
  defaultOctoberCutoffUtc: string;
  amendmentAvailable: boolean;
  activeRuleVersion: string;
  rules: ReconciliationRuleRecord[];
  allObservations: SourceObservationRecord[];
  latest: ReconciliationEvaluation;
  octoberBacktest: ReconciliationEvaluation;
  naivePublishedComparison: ReconciliationEvaluation;
  savedSnapshots: SavedSnapshotRecord[];
}
