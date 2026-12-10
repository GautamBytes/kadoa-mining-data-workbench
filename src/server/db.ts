import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { FixtureManifest, FixtureManifestEntry } from '../shared/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveRepoRoot(): string {
  // Works from both src/server/*.ts and dist/server/server/*.js
  const candidates = [
    path.resolve(__dirname, '..', '..'),
    path.resolve(__dirname, '..', '..', '..'),
    process.cwd(),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'fixtures', 'cordillera', 'manifest.json'))) {
      return dir;
    }
  }
  return path.resolve(__dirname, '..', '..');
}

export function getFixturesDir(): string {
  return path.join(resolveRepoRoot(), 'fixtures', 'cordillera');
}

export function loadFixtureManifest(): FixtureManifest {
  const manifestPath = path.join(getFixturesDir(), 'manifest.json');
  const raw = fs.readFileSync(manifestPath, 'utf8');
  return JSON.parse(raw) as FixtureManifest;
}

export function getFixtureEntry(key: string): FixtureManifestEntry {
  const manifest = loadFixtureManifest();
  const entry = manifest.filings.find((f) => f.key === key);
  if (!entry) {
    throw new Error(`Unknown synthetic fixture key: ${key}`);
  }
  return entry;
}

export function getDefaultDbPath(): string {
  if (process.env.DB_PATH) {
    return path.resolve(process.env.DB_PATH);
  }
  return path.join(resolveRepoRoot(), 'data', 'workbench.db');
}

export function getArchiveDir(dbPath: string): string {
  if (process.env.ARCHIVE_DIR) {
    return path.resolve(process.env.ARCHIVE_DIR);
  }
  return path.join(path.dirname(dbPath), 'archives');
}

export function openDatabase(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 8000;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = NORMAL;
  `);
  initSchema(db);
  return db;
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS archived_filings (
      archive_id TEXT PRIMARY KEY,
      filing_id TEXT NOT NULL,
      doc_revision TEXT NOT NULL,
      doc_hash TEXT NOT NULL,
      pdf_hash TEXT NOT NULL,
      html_bytes INTEGER NOT NULL,
      pdf_bytes INTEGER NOT NULL,
      storage_path TEXT NOT NULL,
      source_url TEXT NOT NULL,
      archived_at TEXT NOT NULL,
      UNIQUE(filing_id, doc_revision, doc_hash)
    );

    CREATE TABLE IF NOT EXISTS trigger_outbox (
      trigger_id TEXT PRIMARY KEY,
      lane TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      filing_id TEXT NOT NULL,
      doc_revision TEXT NOT NULL,
      doc_hash TEXT NOT NULL,
      archive_id TEXT NOT NULL REFERENCES archived_filings(archive_id),
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      replay_count INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_expires_at TEXT,
      skip_reason TEXT,
      created_at TEXT NOT NULL,
      claimed_at TEXT,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_trigger_outbox_lane_status
      ON trigger_outbox(lane, status, created_at);

    CREATE TABLE IF NOT EXISTS extraction_results (
      result_id TEXT PRIMARY KEY,
      lane TEXT NOT NULL,
      trigger_id TEXT NOT NULL,
      filing_id TEXT NOT NULL,
      doc_revision TEXT NOT NULL,
      doc_hash TEXT NOT NULL,
      archive_id TEXT NOT NULL REFERENCES archived_filings(archive_id),
      issuer_code TEXT NOT NULL,
      asset_name TEXT NOT NULL,
      period TEXT NOT NULL,
      extracted_kt REAL NOT NULL,
      reporting_basis TEXT NOT NULL,
      worker_instance_id TEXT NOT NULL,
      worker_pid INTEGER NOT NULL,
      attempt_number INTEGER NOT NULL,
      hash_verified INTEGER NOT NULL,
      committed_at TEXT NOT NULL,
      UNIQUE(lane, filing_id, doc_revision, doc_hash)
    );

    CREATE TABLE IF NOT EXISTS worker_lifecycle_log (
      worker_instance_id TEXT PRIMARY KEY,
      pid INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      stopped_at TEXT,
      reason TEXT
    );

    CREATE TABLE IF NOT EXISTS worker_control (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      hold_after_first_job INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      extract_delay_ms INTEGER NOT NULL DEFAULT 420,
      lease_ttl_ms INTEGER NOT NULL DEFAULT 900,
      crash_after_claim_lane TEXT,
      crash_after_claim_filing_key TEXT
    );

    CREATE TABLE IF NOT EXISTS trigger_audit_log (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      lane TEXT NOT NULL,
      kind TEXT NOT NULL,
      filing_key TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Demo 2: Repair Verification Gate
    CREATE TABLE IF NOT EXISTS golden_snapshots (
      snapshot_id TEXT PRIMARY KEY,
      filing_key TEXT NOT NULL,
      period TEXT NOT NULL,
      expected_contained_cu_kt REAL NOT NULL,
      expected_column_header TEXT NOT NULL,
      doc_hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS repair_verifications (
      verification_id TEXT PRIMARY KEY,
      revision_id TEXT NOT NULL,
      revision_label TEXT NOT NULL,
      candidate_job_id TEXT NOT NULL,
      filing_key TEXT NOT NULL,
      doc_hash TEXT NOT NULL,
      extract_error TEXT,
      extracted_q3_kt REAL,
      extracted_comparative_q2_kt REAL,
      extracted_column_header TEXT,
      source_cell_coordinate TEXT,
      ordinary_dq_passed INTEGER NOT NULL,
      semantic_gate_passed INTEGER NOT NULL,
      verdict TEXT NOT NULL,
      checks_json TEXT NOT NULL,
      rows_json TEXT NOT NULL,
      evaluated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workflow_publication_state (
      workflow_id TEXT PRIMARY KEY,
      published_job_id TEXT NOT NULL,
      published_revision_id TEXT NOT NULL,
      filing_key TEXT NOT NULL,
      published_contained_cu_kt REAL NOT NULL,
      source_column_header TEXT NOT NULL,
      verification_id TEXT,
      published_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS publication_ledger (
      publication_id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      filing_key TEXT NOT NULL,
      published_contained_cu_kt REAL NOT NULL,
      source_column_header TEXT NOT NULL,
      verification_id TEXT,
      published_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS publication_delivery_intents (
      intent_id TEXT PRIMARY KEY,
      delivery_key TEXT NOT NULL UNIQUE,
      publication_id TEXT NOT NULL,
      destination TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      contained_cu_kt REAL NOT NULL,
      row_count INTEGER NOT NULL,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      last_http_status INTEGER,
      last_error TEXT,
      created_at TEXT NOT NULL,
      last_attempt_at TEXT,
      delivered_at TEXT
    );

    CREATE TABLE IF NOT EXISTS mock_destination_deliveries (
      delivery_id TEXT PRIMARY KEY,
      delivery_key TEXT NOT NULL UNIQUE,
      destination TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      contained_cu_kt REAL NOT NULL,
      row_count INTEGER NOT NULL,
      duplicate_attempts_blocked INTEGER NOT NULL DEFAULT 0,
      delivered_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS delivery_audit_log (
      audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_key TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Demo 3: Point-in-Time Dataset Reconciliation
    CREATE TABLE IF NOT EXISTS asset_ownership (
      asset_id TEXT NOT NULL,
      issuer_code TEXT NOT NULL,
      issuer_name TEXT NOT NULL,
      ownership_pct REAL NOT NULL,
      reporting_basis TEXT NOT NULL,
      effective_period TEXT NOT NULL,
      PRIMARY KEY(asset_id, issuer_code, effective_period)
    );

    CREATE TABLE IF NOT EXISTS reconciliation_rules (
      rule_version TEXT PRIMARY KEY,
      tolerance_pct REAL NOT NULL,
      conflict_policy TEXT NOT NULL,
      availability_semantics TEXT NOT NULL,
      description TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS source_observations (
      obs_id TEXT PRIMARY KEY,
      asset_id TEXT NOT NULL,
      asset_alias TEXT NOT NULL,
      issuer_code TEXT NOT NULL,
      period TEXT NOT NULL,
      filing_id TEXT NOT NULL,
      doc_revision TEXT NOT NULL,
      filing_key TEXT NOT NULL,
      doc_hash TEXT NOT NULL,
      reported_kt REAL NOT NULL,
      ownership_pct REAL NOT NULL,
      reporting_basis TEXT NOT NULL,
      implied_100pct_kt REAL NOT NULL,
      source_published_at TEXT NOT NULL,
      ingested_at TEXT NOT NULL,
      first_available_at TEXT NOT NULL,
      source_anchor_json TEXT NOT NULL,
      UNIQUE(asset_id, issuer_code, period, filing_id, doc_revision, doc_hash)
    );

    CREATE TABLE IF NOT EXISTS saved_as_of_snapshots (
      snapshot_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      cutoff_utc TEXT NOT NULL,
      rule_version TEXT NOT NULL REFERENCES reconciliation_rules(rule_version),
      tolerance_pct REAL NOT NULL,
      conflict_policy TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      period TEXT NOT NULL,
      status TEXT NOT NULL,
      canonical_100pct_kt REAL,
      raw_union_kt REAL NOT NULL,
      andr_implied_100pct_kt REAL,
      pmet_implied_100pct_kt REAL,
      discrepancy_pct REAL,
      evidence_json TEXT NOT NULL,
      snapshot_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // Ensure any pre-existing publication rows reopened from an earlier DB carry a durable delivery intent
  reconcileMissingDeliveryIntents(db);
}

function reconcileMissingDeliveryIntents(db: DatabaseSync): void {
  const pubs = db
    .prepare(
      `SELECT publication_id, workflow_id, job_id, revision_id, published_contained_cu_kt, published_at
         FROM publication_ledger`
    )
    .all() as Array<{
    publication_id: string;
    workflow_id: string;
    job_id: string;
    revision_id: string;
    published_contained_cu_kt: number;
    published_at: string;
  }>;

  for (const pub of pubs) {
    const deliveryKey = `MOCK_SNOWFLAKE:${pub.workflow_id}:${pub.job_id}:${pub.revision_id}`;
    const existingIntent = db
      .prepare(`SELECT intent_id FROM publication_delivery_intents WHERE delivery_key = ?`)
      .get(deliveryKey) as { intent_id: string } | undefined;
    if (existingIntent) continue;

    const existingDelivery = db
      .prepare(`SELECT delivered_at FROM mock_destination_deliveries WHERE delivery_key = ?`)
      .get(deliveryKey) as { delivered_at: string } | undefined;

    const intentId = makeDeterministicId('int', deliveryKey);
    db.prepare(
      `INSERT OR IGNORE INTO publication_delivery_intents (
        intent_id, delivery_key, publication_id, destination, workflow_id, job_id, revision_id,
        contained_cu_kt, row_count, status, attempt_count, last_http_status, last_error,
        created_at, last_attempt_at, delivered_at
      ) VALUES (?, ?, ?, 'MOCK_SNOWFLAKE', ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      intentId,
      deliveryKey,
      pub.publication_id,
      pub.workflow_id,
      pub.job_id,
      pub.revision_id,
      pub.published_contained_cu_kt,
      existingDelivery ? 'DELIVERED' : 'PENDING',
      existingDelivery ? 1 : 0,
      existingDelivery ? 200 : null,
      existingDelivery ? null : 'Publication persisted before destination delivery completed; retry delivery.',
      pub.published_at,
      existingDelivery ? existingDelivery.delivered_at : null,
      existingDelivery ? existingDelivery.delivered_at : null
    );
  }
}

export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if connection already rolled back
    }
    throw err;
  }
}

export function seedDatabase(db: DatabaseSync, archiveDir: string): void {
  const manifest = loadFixtureManifest();
  const andrQ2 = manifest.filings.find((f) => f.key === 'ANDR_Q2_2026_v1');
  const andrQ3 = manifest.filings.find((f) => f.key === 'ANDR_Q3_2026_v1');
  const pmetQ3v1 = manifest.filings.find((f) => f.key === 'PMET_Q3_2026_v1');

  if (!andrQ2 || !andrQ3 || !pmetQ3v1) {
    throw new Error('Missing expected Cordillera fixtures in manifest.json');
  }

  fs.mkdirSync(archiveDir, { recursive: true });

  runInTransaction(db, () => {
    // Worker control row
    db.prepare(`
      INSERT OR REPLACE INTO worker_control (
        id, hold_after_first_job, paused, extract_delay_ms, lease_ttl_ms,
        crash_after_claim_lane, crash_after_claim_filing_key
      ) VALUES (1, 0, 0, 420, 900, NULL, NULL)
    `).run();

    // Demo 2 golden baseline + initial clean published state
    const existingGolden = db
      .prepare('SELECT snapshot_id FROM golden_snapshots WHERE snapshot_id = ?')
      .get('golden_andr_q2_2026');

    if (!existingGolden) {
      db.prepare(`
        INSERT INTO golden_snapshots (
          snapshot_id, filing_key, period, expected_contained_cu_kt, expected_column_header, doc_hash
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        'golden_andr_q2_2026',
        'ANDR_Q2_2026_v1',
        'CY2026 Q2',
        192.0,
        'Contained Cu (kt)',
        andrQ2.htmlSha256
      );

      db.prepare(`
        INSERT INTO workflow_publication_state (
          workflow_id, published_job_id, published_revision_id, filing_key,
          published_contained_cu_kt, source_column_header, verification_id, published_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
      `).run(
        'wf_andr_cordillera_prod',
        'job_andr_q2_baseline_01',
        'rev1',
        'ANDR_Q2_2026_v1',
        192.0,
        'Contained Cu (kt)',
        '2026-07-20T08:05:00Z'
      );

      db.prepare(`
        INSERT INTO publication_ledger (
          publication_id, workflow_id, job_id, revision_id, filing_key,
          published_contained_cu_kt, source_column_header, verification_id, published_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
      `).run(
        'pub_andr_q2_baseline_01',
        'wf_andr_cordillera_prod',
        'job_andr_q2_baseline_01',
        'rev1',
        'ANDR_Q2_2026_v1',
        192.0,
        'Contained Cu (kt)',
        '2026-07-20T08:05:00Z'
      );

      const baselineDeliveryKey = 'MOCK_SNOWFLAKE:wf_andr_cordillera_prod:job_andr_q2_baseline_01:rev1';
      db.prepare(`
        INSERT INTO publication_delivery_intents (
          intent_id, delivery_key, publication_id, destination, workflow_id, job_id, revision_id,
          contained_cu_kt, row_count, status, attempt_count, last_http_status, last_error,
          created_at, last_attempt_at, delivered_at
        ) VALUES (?, ?, ?, 'MOCK_SNOWFLAKE', ?, ?, ?, ?, 1, 'DELIVERED', 1, 200, NULL, ?, ?, ?)
      `).run(
        makeDeterministicId('int', baselineDeliveryKey),
        baselineDeliveryKey,
        'pub_andr_q2_baseline_01',
        'wf_andr_cordillera_prod',
        'job_andr_q2_baseline_01',
        'rev1',
        192.0,
        '2026-07-20T08:05:00Z',
        '2026-07-20T08:05:02Z',
        '2026-07-20T08:05:02Z'
      );

      db.prepare(`
        INSERT INTO mock_destination_deliveries (
          delivery_id, delivery_key, destination, workflow_id, job_id, revision_id,
          contained_cu_kt, row_count, duplicate_attempts_blocked, delivered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        'dlv_baseline_01',
        baselineDeliveryKey,
        'MOCK_SNOWFLAKE',
        'wf_andr_cordillera_prod',
        'job_andr_q2_baseline_01',
        'rev1',
        192.0,
        1,
        '2026-07-20T08:05:02Z'
      );

      db.prepare(`
        INSERT INTO delivery_audit_log (delivery_key, revision_id, outcome, detail, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        baselineDeliveryKey,
        'rev1',
        'DELIVERED',
        'Baseline Q2 2026 publication delivered to MOCK_SNOWFLAKE (192.0 kt contained Cu).',
        '2026-07-20T08:05:02Z'
      );
    }

    // Demo 3 ownership ledger
    db.prepare(`
      INSERT OR IGNORE INTO asset_ownership (
        asset_id, issuer_code, issuer_name, ownership_pct, reporting_basis, effective_period
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run('MINE_CL_CORDILLERA', 'ANDR', 'Andes Resources Ltd.', 60, 'CONSOLIDATED_100', 'CY2026 Q3');

    db.prepare(`
      INSERT OR IGNORE INTO asset_ownership (
        asset_id, issuer_code, issuer_name, ownership_pct, reporting_basis, effective_period
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run('MINE_CL_CORDILLERA', 'PMET', 'Pacific Metals Corp.', 40, 'EQUITY_SHARE', 'CY2026 Q3');

    // Demo 3 versioned reconciliation rules
    db.prepare(`
      INSERT OR IGNORE INTO reconciliation_rules (
        rule_version, tolerance_pct, conflict_policy, availability_semantics, description, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      'recon-v1.0.0',
      2.0,
      'WITHHOLD_CANONICAL',
      'FIRST_AVAILABLE_AT_LTE_CUTOFF',
      'Withhold canonical asset total whenever comparable 100%-basis issuer disclosures disagree by > 2.0%.',
      1,
      '2026-10-01T00:00:00Z'
    );

    db.prepare(`
      INSERT OR IGNORE INTO reconciliation_rules (
        rule_version, tolerance_pct, conflict_policy, availability_semantics, description, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      'recon-v1.1.0',
      10.0,
      'WITHHOLD_CANONICAL',
      'FIRST_AVAILABLE_AT_LTE_CUTOFF',
      'Relaxed tolerance draft (10.0%) used to verify that saved snapshots remain pinned to their original rule version.',
      0,
      '2026-10-25T00:00:00Z'
    );

    // Demo 3 initial verified observations (Oct 18, 2026 — before late amendment PMET_Q3_2026_v2)
    db.prepare(`
      INSERT OR IGNORE INTO source_observations (
        obs_id, asset_id, asset_alias, issuer_code, period, filing_id, doc_revision,
        filing_key, doc_hash, reported_kt, ownership_pct, reporting_basis, implied_100pct_kt,
        source_published_at, ingested_at, first_available_at, source_anchor_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'obs_andr_q3_v1',
      'MINE_CL_CORDILLERA',
      andrQ3.assetAlias,
      'ANDR',
      'CY2026 Q3',
      andrQ3.filingId,
      andrQ3.docRevision,
      andrQ3.key,
      andrQ3.htmlSha256,
      200.0,
      60,
      'CONSOLIDATED_100',
      200.0,
      andrQ3.sourcePublishedAt,
      andrQ3.ingestedAt,
      andrQ3.firstAvailableAt,
      JSON.stringify(andrQ3.sourceAnchor)
    );

    db.prepare(`
      INSERT OR IGNORE INTO source_observations (
        obs_id, asset_id, asset_alias, issuer_code, period, filing_id, doc_revision,
        filing_key, doc_hash, reported_kt, ownership_pct, reporting_basis, implied_100pct_kt,
        source_published_at, ingested_at, first_available_at, source_anchor_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'obs_pmet_q3_v1',
      'MINE_CL_CORDILLERA',
      pmetQ3v1.assetAlias,
      'PMET',
      'CY2026 Q3',
      pmetQ3v1.filingId,
      pmetQ3v1.docRevision,
      pmetQ3v1.key,
      pmetQ3v1.htmlSha256,
      74.0,
      40,
      'EQUITY_SHARE',
      185.0,
      pmetQ3v1.sourcePublishedAt,
      pmetQ3v1.ingestedAt,
      pmetQ3v1.firstAvailableAt,
      JSON.stringify(pmetQ3v1.sourceAnchor)
    );
  });
}

export function resetDatabase(db: DatabaseSync, archiveDir: string): void {
  runInTransaction(db, () => {
    db.exec(`
      DELETE FROM extraction_results;
      DELETE FROM trigger_outbox;
      DELETE FROM archived_filings;
      DELETE FROM worker_lifecycle_log;
      DELETE FROM trigger_audit_log;
      DELETE FROM repair_verifications;
      DELETE FROM workflow_publication_state;
      DELETE FROM publication_ledger;
      DELETE FROM publication_delivery_intents;
      DELETE FROM mock_destination_deliveries;
      DELETE FROM delivery_audit_log;
      DELETE FROM golden_snapshots;
      DELETE FROM saved_as_of_snapshots;
      DELETE FROM source_observations;
      DELETE FROM reconciliation_rules;
      DELETE FROM asset_ownership;
    `);
  });

  if (fs.existsSync(archiveDir)) {
    for (const entry of fs.readdirSync(archiveDir)) {
      fs.rmSync(path.join(archiveDir, entry), { recursive: true, force: true });
    }
  }

  seedDatabase(db, archiveDir);
}

export function makeDeterministicId(prefix: string, seed: string): string {
  const hash = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 12);
  return `${prefix}_${hash}`;
}
