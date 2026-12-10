import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  IssuerCode,
  ReconciliationEvaluation,
  ReconciliationRuleRecord,
  ReconciliationStateResponse,
  ReportingBasis,
  SavedSnapshotRecord,
  SourceAnchor,
  SourceObservationRecord,
} from '../shared/types.js';
import { getFixtureEntry, getFixturesDir, makeDeterministicId, runInTransaction } from './db.js';
import { parsePmetFiling } from './parsers/pmetParser.js';

export const DEFAULT_OCTOBER_CUTOFF_UTC = '2026-10-18T23:59:59Z';
const ASSET_ID = 'MINE_CL_CORDILLERA';
const ASSET_NAME = 'Cordillera Copper Mine';
const PERIOD = 'CY2026 Q3';

const EXPLICIT_ZONED_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export class CutoffValidationError extends Error {
  public readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'CutoffValidationError';
  }
}

export interface ParsedUtcInstant {
  epochNs: bigint;
  canonicalUtc: string;
}

/**
 * Strictly validates an explicitly zoned ISO-8601 timestamp (e.g., 2026-10-18T23:59:59Z,
 * 2026-10-19T07:59:59+08:00, 2026-10-19T06:15:00.000Z), rejects date-only, unzoned,
 * out-of-range calendar dates (e.g., Feb 30), and non-date strings, and produces both
 * an exact nanosecond instant for comparison and a single canonical UTC string.
 */
export function parseExplicitZonedTimestamp(raw: unknown, fieldName = 'cutoffUtc'): ParsedUtcInstant {
  if (typeof raw !== 'string') {
    throw new CutoffValidationError(
      `Invalid ${fieldName}: expected an explicitly zoned ISO-8601 timestamp string (for example, 2026-10-18T23:59:59Z or 2026-10-19T07:59:59+08:00).`
    );
  }

  const trimmed = raw.trim();
  const match = EXPLICIT_ZONED_ISO_RE.exec(trimmed);
  if (!match) {
    throw new CutoffValidationError(
      `Invalid ${fieldName} "${raw}": must be a valid ISO-8601 timestamp with an explicit timezone ("Z" or "+HH:MM"/"-HH:MM").`
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? '';
  const zone = match[8];

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new CutoffValidationError(
      `Invalid ${fieldName} "${raw}": calendar date or time component is out of range.`
    );
  }

  // Verify calendar validity without JS Date rollover (e.g. reject 2026-02-30)
  const baseMs = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const check = new Date(baseMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    throw new CutoffValidationError(
      `Invalid ${fieldName} "${raw}": non-existent calendar date.`
    );
  }

  const fracNs = BigInt((fracRaw + '000000000').slice(0, 9));
  let offsetMinutes = 0;
  if (zone !== 'Z' && zone !== 'z') {
    const sign = zone[0] === '-' ? -1 : 1;
    const offH = Number(zone.slice(1, 3));
    const offM = Number(zone.slice(4, 6));
    offsetMinutes = sign * (offH * 60 + offM);
  }

  // UTC instant = local civil time - timezone offset
  const epochNs =
    BigInt(baseMs) * 1_000_000n + fracNs - BigInt(offsetMinutes) * 60n * 1_000_000_000n;

  // Format single canonical UTC string:
  // whole seconds -> YYYY-MM-DDTHH:MM:SSZ
  // non-zero sub-second -> YYYY-MM-DDTHH:MM:SS.<trimmed>Z
  const nsPerSec = 1_000_000_000n;
  let wholeSeconds = epochNs / nsPerSec;
  let remNs = epochNs % nsPerSec;
  if (remNs < 0n) {
    wholeSeconds -= 1n;
    remNs += nsPerSec;
  }

  const utcDate = new Date(Number(wholeSeconds) * 1000);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad4 = (n: number) => String(n).padStart(4, '0');
  const datePart = `${pad4(utcDate.getUTCFullYear())}-${pad2(utcDate.getUTCMonth() + 1)}-${pad2(
    utcDate.getUTCDate()
  )}T${pad2(utcDate.getUTCHours())}:${pad2(utcDate.getUTCMinutes())}:${pad2(
    utcDate.getUTCSeconds()
  )}`;

  let canonicalUtc = `${datePart}Z`;
  if (remNs > 0n) {
    const fracTrimmed = String(remNs).padStart(9, '0').replace(/0+$/, '');
    canonicalUtc = `${datePart}.${fracTrimmed}Z`;
  }

  return { epochNs, canonicalUtc };
}

export function resolveCutoffInstant(raw: unknown): ParsedUtcInstant {
  if (raw === undefined) {
    return parseExplicitZonedTimestamp(DEFAULT_OCTOBER_CUTOFF_UTC, 'cutoffUtc');
  }
  return parseExplicitZonedTimestamp(raw, 'cutoffUtc');
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function getAllRules(db: DatabaseSync): {
  activeRuleVersion: string;
  rules: ReconciliationRuleRecord[];
} {
  const rows = db
    .prepare(
      `SELECT rule_version, tolerance_pct, conflict_policy, availability_semantics,
              description, is_active, created_at
         FROM reconciliation_rules
        ORDER BY created_at ASC`
    )
    .all() as Array<{
    rule_version: string;
    tolerance_pct: number;
    conflict_policy: 'WITHHOLD_CANONICAL';
    availability_semantics: 'FIRST_AVAILABLE_AT_LTE_CUTOFF';
    description: string;
    is_active: number;
    created_at: string;
  }>;

  const active = rows.find((r) => r.is_active === 1) ?? rows[0];
  return {
    activeRuleVersion: active.rule_version,
    rules: rows.map((r) => ({
      ruleVersion: r.rule_version,
      tolerancePct: r.tolerance_pct,
      conflictPolicy: r.conflict_policy,
      availabilitySemantics: r.availability_semantics,
      description: r.description,
      createdAt: r.created_at,
    })),
  };
}

function getRule(db: DatabaseSync, ruleVersion?: string): ReconciliationRuleRecord {
  const { activeRuleVersion, rules } = getAllRules(db);
  const target = ruleVersion ?? activeRuleVersion;
  const found = rules.find((r) => r.ruleVersion === target);
  if (!found) {
    const err = new CutoffValidationError(`Unknown reconciliation rule version: ${target}`);
    throw err;
  }
  return found;
}

function listAllObservations(db: DatabaseSync): SourceObservationRecord[] {
  const issuerNames = new Map<string, string>();
  const ownerRows = db
    .prepare(`SELECT issuer_code, issuer_name FROM asset_ownership WHERE asset_id = ?`)
    .all(ASSET_ID) as Array<{ issuer_code: string; issuer_name: string }>;
  for (const r of ownerRows) {
    issuerNames.set(r.issuer_code, r.issuer_name);
  }

  const rows = db
    .prepare(
      `SELECT obs_id, asset_id, asset_alias, issuer_code, period, filing_id, doc_revision,
              filing_key, doc_hash, reported_kt, ownership_pct, reporting_basis, implied_100pct_kt,
              source_published_at, ingested_at, first_available_at, source_anchor_json
         FROM source_observations
        WHERE asset_id = ? AND period = ?`
    )
    .all(ASSET_ID, PERIOD) as Array<{
    obs_id: string;
    asset_id: string;
    asset_alias: string;
    issuer_code: IssuerCode;
    period: string;
    filing_id: string;
    doc_revision: string;
    filing_key: string;
    doc_hash: string;
    reported_kt: number;
    ownership_pct: number;
    reporting_basis: ReportingBasis;
    implied_100pct_kt: number;
    source_published_at: string;
    ingested_at: string;
    first_available_at: string;
    source_anchor_json: string;
  }>;

  return rows
    .map((r) => ({
      obsId: r.obs_id,
      assetId: r.asset_id,
      assetAlias: r.asset_alias,
      issuerCode: r.issuer_code,
      issuerName: issuerNames.get(r.issuer_code) ?? r.issuer_code,
      period: r.period,
      filingId: r.filing_id,
      docRevision: r.doc_revision,
      filingKey: r.filing_key,
      docHash: r.doc_hash,
      reportedKt: r.reported_kt,
      ownershipPct: r.ownership_pct,
      reportingBasis: r.reporting_basis,
      implied100PctKt: r.implied_100pct_kt,
      sourcePublishedAt: r.source_published_at,
      ingestedAt: r.ingested_at,
      firstAvailableAt: r.first_available_at,
      sourceAnchor: JSON.parse(r.source_anchor_json) as SourceAnchor,
      htmlUrl: `/fixtures/${r.filing_key}.html`,
      pdfUrl: `/fixtures/${r.filing_key}.pdf`,
    }))
    .sort((a, b) => {
      const aNs = parseExplicitZonedTimestamp(a.firstAvailableAt, 'firstAvailableAt').epochNs;
      const bNs = parseExplicitZonedTimestamp(b.firstAvailableAt, 'firstAvailableAt').epochNs;
      if (aNs !== bNs) return aNs < bNs ? -1 : 1;
      if (a.docRevision !== b.docRevision) return a.docRevision.localeCompare(b.docRevision);
      return a.obsId.localeCompare(b.obsId);
    });
}

export function evaluateReconciliation(
  db: DatabaseSync,
  options: {
    mode: 'LATEST' | 'AS_OF_AVAILABLE' | 'NAIVE_SOURCE_PUBLISHED_DIAGNOSTIC';
    cutoffUtc?: unknown;
    ruleVersion?: string;
  }
): ReconciliationEvaluation {
  const rule = getRule(db, options.ruleVersion);
  const all = listAllObservations(db);

  const parsedCutoff =
    options.mode === 'LATEST'
      ? null
      : resolveCutoffInstant(options.cutoffUtc === null ? undefined : options.cutoffUtc);
  const cutoffUtc = parsedCutoff ? parsedCutoff.canonicalUtc : null;

  const eligible: SourceObservationRecord[] = [];
  const excludedAfterCutoff: SourceObservationRecord[] = [];

  for (const obs of all) {
    if (options.mode === 'LATEST') {
      eligible.push(obs);
    } else if (options.mode === 'AS_OF_AVAILABLE') {
      const availableNs = parseExplicitZonedTimestamp(
        obs.firstAvailableAt,
        'firstAvailableAt'
      ).epochNs;
      if (parsedCutoff && availableNs <= parsedCutoff.epochNs) {
        eligible.push(obs);
      } else {
        excludedAfterCutoff.push(obs);
      }
    } else {
      const publishedNs = parseExplicitZonedTimestamp(
        obs.sourcePublishedAt,
        'sourcePublishedAt'
      ).epochNs;
      if (parsedCutoff && publishedNs <= parsedCutoff.epochNs) {
        eligible.push(obs);
      } else {
        excludedAfterCutoff.push(obs);
      }
    }
  }

  // Latest eligible revision per issuer compared by parsed instants
  const latestByIssuer = new Map<IssuerCode, SourceObservationRecord>();
  for (const obs of eligible) {
    const prev = latestByIssuer.get(obs.issuerCode);
    if (!prev) {
      latestByIssuer.set(obs.issuerCode, obs);
      continue;
    }
    const obsNs = parseExplicitZonedTimestamp(obs.firstAvailableAt, 'firstAvailableAt').epochNs;
    const prevNs = parseExplicitZonedTimestamp(prev.firstAvailableAt, 'firstAvailableAt').epochNs;
    if (obsNs > prevNs || (obsNs === prevNs && obs.docRevision > prev.docRevision)) {
      latestByIssuer.set(obs.issuerCode, obs);
    }
  }

  const evidence = [...latestByIssuer.values()].sort((a, b) =>
    a.issuerCode.localeCompare(b.issuerCode)
  );
  const andr = latestByIssuer.get('ANDR') ?? null;
  const pmet = latestByIssuer.get('PMET') ?? null;

  const rawUnionKt = round1(evidence.reduce((sum, o) => sum + o.reportedKt, 0));
  const andrImplied = andr ? round1(andr.implied100PctKt) : null;
  const pmetImplied = pmet ? round1(pmet.implied100PctKt) : null;

  let discrepancyPct: number | null = null;
  let status: 'RECONCILED' | 'CONFLICT_WITHHELD' = 'CONFLICT_WITHHELD';
  let canonical100PctKt: number | null = null;
  let andrEquityKt: number | null = null;
  let pmetEquityKt: number | null = null;
  let explanation = '';

  if (andrImplied !== null && pmetImplied !== null) {
    const denom = Math.max(andrImplied, pmetImplied);
    discrepancyPct = denom > 0 ? round2((Math.abs(andrImplied - pmetImplied) / denom) * 100) : 0;

    if (discrepancyPct <= rule.tolerancePct) {
      status = 'RECONCILED';
      canonical100PctKt = round1((andrImplied + pmetImplied) / 2);
      andrEquityKt = round1(canonical100PctKt * ((andr?.ownershipPct ?? 60) / 100));
      pmetEquityKt = round1(canonical100PctKt * ((pmet?.ownershipPct ?? 40) / 100));
      explanation =
        `Resolved Andes Resources (${andr?.reportedKt.toFixed(1)} kt consolidated 100%) and ` +
        `Pacific Metals (${pmet?.reportedKt.toFixed(1)} kt at 40% equity → ${pmetImplied.toFixed(1)} kt implied 100%) ` +
        `to ${ASSET_ID}. Variance ${discrepancyPct.toFixed(2)}% <= ${rule.tolerancePct.toFixed(1)}% (${rule.ruleVersion}); ` +
        `eliminated ${round1(rawUnionKt - canonical100PctKt).toFixed(1)} kt raw double-count.`;
    } else {
      status = 'CONFLICT_WITHHELD';
      canonical100PctKt = null;
      explanation =
        `Withheld canonical total under ${rule.ruleVersion}: Andes Resources implies ${andrImplied.toFixed(1)} kt (100% consolidated) ` +
        `while Pacific Metals (${pmet?.reportedKt.toFixed(1)} kt at 40% equity) implies ${pmetImplied.toFixed(1)} kt ` +
        `(${discrepancyPct.toFixed(2)}% variance > ${rule.tolerancePct.toFixed(1)}% limit). Both source rows remain preserved.`;
    }
  } else {
    explanation = 'Insufficient issuer coverage to reconcile MINE_CL_CORDILLERA.';
  }

  const doubleCountDeltaKt =
    canonical100PctKt !== null
      ? round1(rawUnionKt - canonical100PctKt)
      : andrImplied !== null
        ? round1(rawUnionKt - andrImplied)
        : 0;

  return {
    mode: options.mode,
    cutoffUtc,
    ruleVersion: rule.ruleVersion,
    tolerancePct: rule.tolerancePct,
    assetId: ASSET_ID,
    assetName: ASSET_NAME,
    period: PERIOD,
    rawUnionKt,
    doubleCountDeltaKt,
    status,
    canonical100PctKt,
    andrImplied100PctKt: andrImplied,
    pmetImplied100PctKt: pmetImplied,
    discrepancyPct,
    andrEquityKt,
    pmetEquityKt,
    explanation,
    evidence,
    excludedAfterCutoff,
  };
}

export function saveAsOfSnapshot(
  db: DatabaseSync,
  input?: { label?: string; cutoffUtc?: unknown; ruleVersion?: string }
): SavedSnapshotRecord {
  const parsedCutoff = resolveCutoffInstant(input?.cutoffUtc);
  const canonicalCutoffUtc = parsedCutoff.canonicalUtc;
  const label = input?.label?.trim() || 'October 18, 2026 UTC Backtest Snapshot';

  const evalResult = evaluateReconciliation(db, {
    mode: 'AS_OF_AVAILABLE',
    cutoffUtc: canonicalCutoffUtc,
    ruleVersion: input?.ruleVersion,
  });

  const hashPayload = JSON.stringify({
    cutoffUtc: canonicalCutoffUtc,
    ruleVersion: evalResult.ruleVersion,
    tolerancePct: evalResult.tolerancePct,
    status: evalResult.status,
    canonical100PctKt: evalResult.canonical100PctKt,
    rawUnionKt: evalResult.rawUnionKt,
    evidence: evalResult.evidence.map((e) => ({
      obsId: e.obsId,
      filingKey: e.filingKey,
      docHash: e.docHash,
      reportedKt: e.reportedKt,
      implied100PctKt: e.implied100PctKt,
      sourcePublishedAt: parseExplicitZonedTimestamp(e.sourcePublishedAt, 'sourcePublishedAt')
        .canonicalUtc,
      ingestedAt: parseExplicitZonedTimestamp(e.ingestedAt, 'ingestedAt').canonicalUtc,
      firstAvailableAt: parseExplicitZonedTimestamp(e.firstAvailableAt, 'firstAvailableAt')
        .canonicalUtc,
    })),
  });
  const snapshotHash = crypto.createHash('sha256').update(hashPayload).digest('hex');
  const snapshotId = makeDeterministicId(
    'snap',
    `${canonicalCutoffUtc}:${evalResult.ruleVersion}:${snapshotHash}`
  );
  const now = new Date().toISOString();

  runInTransaction(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO saved_as_of_snapshots (
        snapshot_id, label, cutoff_utc, rule_version, tolerance_pct, conflict_policy,
        asset_id, period, status, canonical_100pct_kt, raw_union_kt,
        andr_implied_100pct_kt, pmet_implied_100pct_kt, discrepancy_pct,
        evidence_json, snapshot_hash, created_at
      ) VALUES (?, ?, ?, ?, ?, 'WITHHOLD_CANONICAL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      snapshotId,
      label,
      canonicalCutoffUtc,
      evalResult.ruleVersion,
      evalResult.tolerancePct,
      ASSET_ID,
      PERIOD,
      evalResult.status,
      evalResult.canonical100PctKt,
      evalResult.rawUnionKt,
      evalResult.andrImplied100PctKt,
      evalResult.pmetImplied100PctKt,
      evalResult.discrepancyPct,
      JSON.stringify(evalResult.evidence),
      snapshotHash,
      now
    );
  });

  const saved = listSavedSnapshots(db).find((s) => s.snapshotId === snapshotId);
  if (!saved) {
    throw new Error(`Failed to read persisted snapshot ${snapshotId}`);
  }
  return saved;
}

export function ingestLateAmendment(db: DatabaseSync): {
  ingested: boolean;
  observation: SourceObservationRecord;
  state: ReconciliationStateResponse;
} {
  const entry = getFixtureEntry('PMET_Q3_2026_v2');
  const html = fs.readFileSync(path.join(getFixturesDir(), entry.htmlFile), 'utf8');
  const parsed = parsePmetFiling(html);
  const row = parsed[0];
  const reportedKt = row.attributableContainedCuKt;
  const implied100PctKt = round1(reportedKt / (entry.ownershipPct / 100));

  const existing = db
    .prepare(`SELECT obs_id FROM source_observations WHERE obs_id = 'obs_pmet_q3_v2'`)
    .get() as { obs_id: string } | undefined;

  if (!existing) {
    runInTransaction(db, () => {
      db.prepare(
        `INSERT INTO source_observations (
          obs_id, asset_id, asset_alias, issuer_code, period, filing_id, doc_revision,
          filing_key, doc_hash, reported_kt, ownership_pct, reporting_basis, implied_100pct_kt,
          source_published_at, ingested_at, first_available_at, source_anchor_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'obs_pmet_q3_v2',
        ASSET_ID,
        row.asset,
        'PMET',
        PERIOD,
        entry.filingId,
        entry.docRevision,
        entry.key,
        entry.htmlSha256,
        reportedKt,
        entry.ownershipPct,
        entry.reportingBasis,
        implied100PctKt,
        entry.sourcePublishedAt,
        entry.ingestedAt,
        entry.firstAvailableAt,
        JSON.stringify(entry.sourceAnchor)
      );
    });
  }

  const all = listAllObservations(db);
  const obs = all.find((o) => o.obsId === 'obs_pmet_q3_v2');
  if (!obs) {
    throw new Error('Failed to load ingested PMET_Q3_2026_v2 observation');
  }

  return {
    ingested: !existing,
    observation: obs,
    state: getReconciliationState(db),
  };
}

export function setActiveReconciliationRule(
  db: DatabaseSync,
  ruleVersion: string
): ReconciliationStateResponse {
  getRule(db, ruleVersion);
  runInTransaction(db, () => {
    db.prepare(`UPDATE reconciliation_rules SET is_active = 0`).run();
    db.prepare(`UPDATE reconciliation_rules SET is_active = 1 WHERE rule_version = ?`).run(
      ruleVersion
    );
  });
  return getReconciliationState(db);
}

export function listSavedSnapshots(db: DatabaseSync): SavedSnapshotRecord[] {
  const rows = db
    .prepare(
      `SELECT snapshot_id, label, cutoff_utc, rule_version, tolerance_pct, conflict_policy,
              asset_id, period, status, canonical_100pct_kt, raw_union_kt,
              andr_implied_100pct_kt, pmet_implied_100pct_kt, discrepancy_pct,
              evidence_json, snapshot_hash, created_at
         FROM saved_as_of_snapshots
        ORDER BY created_at DESC, rowid DESC`
    )
    .all() as Array<{
    snapshot_id: string;
    label: string;
    cutoff_utc: string;
    rule_version: string;
    tolerance_pct: number;
    conflict_policy: string;
    asset_id: string;
    period: string;
    status: 'RECONCILED' | 'CONFLICT_WITHHELD';
    canonical_100pct_kt: number | null;
    raw_union_kt: number;
    andr_implied_100pct_kt: number | null;
    pmet_implied_100pct_kt: number | null;
    discrepancy_pct: number | null;
    evidence_json: string;
    snapshot_hash: string;
    created_at: string;
  }>;

  return rows.map((r) => ({
    snapshotId: r.snapshot_id,
    label: r.label,
    cutoffUtc: r.cutoff_utc,
    ruleVersion: r.rule_version,
    tolerancePct: r.tolerance_pct,
    conflictPolicy: r.conflict_policy,
    assetId: r.asset_id,
    period: r.period,
    status: r.status,
    canonical100PctKt: r.canonical_100pct_kt,
    rawUnionKt: r.raw_union_kt,
    andrImplied100PctKt: r.andr_implied_100pct_kt,
    pmetImplied100PctKt: r.pmet_implied_100pct_kt,
    discrepancyPct: r.discrepancy_pct,
    evidence: JSON.parse(r.evidence_json) as SourceObservationRecord[],
    snapshotHash: r.snapshot_hash,
    createdAt: r.created_at,
  }));
}

export function getReconciliationState(
  db: DatabaseSync,
  cutoffUtc?: unknown
): ReconciliationStateResponse {
  const parsedCutoff = resolveCutoffInstant(cutoffUtc);
  const { activeRuleVersion, rules } = getAllRules(db);
  const allObservations = listAllObservations(db);
  const amendmentAvailable = allObservations.some((o) => o.obsId === 'obs_pmet_q3_v2');

  return {
    asset: {
      assetId: ASSET_ID,
      name: ASSET_NAME,
      region: 'Antofagasta Region, Chile',
      period: PERIOD,
    },
    defaultOctoberCutoffUtc: DEFAULT_OCTOBER_CUTOFF_UTC,
    amendmentAvailable,
    activeRuleVersion,
    rules,
    allObservations,
    latest: evaluateReconciliation(db, { mode: 'LATEST', ruleVersion: activeRuleVersion }),
    octoberBacktest: evaluateReconciliation(db, {
      mode: 'AS_OF_AVAILABLE',
      cutoffUtc: parsedCutoff.canonicalUtc,
      ruleVersion: 'recon-v1.0.0',
    }),
    naivePublishedComparison: evaluateReconciliation(db, {
      mode: 'NAIVE_SOURCE_PUBLISHED_DIAGNOSTIC',
      cutoffUtc: parsedCutoff.canonicalUtc,
      ruleVersion: 'recon-v1.0.0',
    }),
    savedSnapshots: listSavedSnapshots(db),
  };
}
