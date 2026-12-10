import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ArchivedFilingRecord } from '../shared/types.js';
import { makeDeterministicId } from './db.js';

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export interface ArchiveInput {
  filingId: string;
  docRevision: string;
  sourceUrl: string;
  htmlBytes: Buffer;
  pdfBytes: Buffer;
}

/**
 * Persists exact immutable filing bytes on disk and indexes them in SQLite.
 * Keyed by (filing_id, doc_revision, doc_hash) so queued triggers always read the
 * exact byte payload observed when the monitor event fired.
 */
export function archiveFilingBytes(
  db: DatabaseSync,
  archiveDir: string,
  input: ArchiveInput
): ArchivedFilingRecord {
  const docHash = sha256Buffer(input.htmlBytes);
  const pdfHash = sha256Buffer(input.pdfBytes);
  const existing = db
    .prepare(
      `SELECT archive_id, filing_id, doc_revision, doc_hash, pdf_hash, html_bytes, pdf_bytes,
              storage_path, source_url, archived_at
         FROM archived_filings
        WHERE filing_id = ? AND doc_revision = ? AND doc_hash = ?`
    )
    .get(input.filingId, input.docRevision, docHash) as
    | {
        archive_id: string;
        filing_id: string;
        doc_revision: string;
        doc_hash: string;
        pdf_hash: string;
        html_bytes: number;
        pdf_bytes: number;
        storage_path: string;
        source_url: string;
        archived_at: string;
      }
    | undefined;

  if (existing && fs.existsSync(existing.storage_path)) {
    return {
      archiveId: existing.archive_id,
      filingId: existing.filing_id,
      docRevision: existing.doc_revision,
      docHash: existing.doc_hash,
      pdfHash: existing.pdf_hash,
      htmlBytes: existing.html_bytes,
      pdfBytes: existing.pdf_bytes,
      storagePath: existing.storage_path,
      sourceUrl: existing.source_url,
      archivedAt: existing.archived_at,
    };
  }

  fs.mkdirSync(archiveDir, { recursive: true });
  const archiveId = makeDeterministicId(
    'arc',
    `${input.filingId}:${input.docRevision}:${docHash}`
  );
  const htmlFileName = `${input.filingId}_${input.docRevision}_${docHash.slice(0, 12)}.html`;
  const pdfFileName = `${input.filingId}_${input.docRevision}_${pdfHash.slice(0, 12)}.pdf`;
  const storagePath = path.join(archiveDir, htmlFileName);
  const pdfPath = path.join(archiveDir, pdfFileName);

  // Atomic temp-then-rename write
  const tmpHtml = `${storagePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpHtml, input.htmlBytes);
  fs.renameSync(tmpHtml, storagePath);

  const tmpPdf = `${pdfPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPdf, input.pdfBytes);
  fs.renameSync(tmpPdf, pdfPath);

  const archivedAt = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO archived_filings (
      archive_id, filing_id, doc_revision, doc_hash, pdf_hash,
      html_bytes, pdf_bytes, storage_path, source_url, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    archiveId,
    input.filingId,
    input.docRevision,
    docHash,
    pdfHash,
    input.htmlBytes.length,
    input.pdfBytes.length,
    storagePath,
    input.sourceUrl,
    archivedAt
  );

  return {
    archiveId,
    filingId: input.filingId,
    docRevision: input.docRevision,
    docHash,
    pdfHash,
    htmlBytes: input.htmlBytes.length,
    pdfBytes: input.pdfBytes.length,
    storagePath,
    sourceUrl: input.sourceUrl,
    archivedAt,
  };
}

export function readVerifiedArchiveHtml(
  db: DatabaseSync,
  archiveId: string,
  expectedDocHash: string
): { html: string; bytes: Buffer; hashVerified: boolean; archive: ArchivedFilingRecord } {
  const row = db
    .prepare(
      `SELECT archive_id, filing_id, doc_revision, doc_hash, pdf_hash, html_bytes, pdf_bytes,
              storage_path, source_url, archived_at
         FROM archived_filings
        WHERE archive_id = ?`
    )
    .get(archiveId) as
    | {
        archive_id: string;
        filing_id: string;
        doc_revision: string;
        doc_hash: string;
        pdf_hash: string;
        html_bytes: number;
        pdf_bytes: number;
        storage_path: string;
        source_url: string;
        archived_at: string;
      }
    | undefined;

  if (!row) {
    throw new Error(`Archive ${archiveId} not found`);
  }

  const bytes = fs.readFileSync(row.storage_path);
  const actualHash = sha256Buffer(bytes);
  if (actualHash !== expectedDocHash || row.doc_hash !== expectedDocHash) {
    throw new Error(
      `Archive integrity check failed for ${archiveId}: expected ${expectedDocHash}, got ${actualHash}`
    );
  }

  return {
    html: bytes.toString('utf8'),
    bytes,
    hashVerified: true,
    archive: {
      archiveId: row.archive_id,
      filingId: row.filing_id,
      docRevision: row.doc_revision,
      docHash: row.doc_hash,
      pdfHash: row.pdf_hash,
      htmlBytes: row.html_bytes,
      pdfBytes: row.pdf_bytes,
      storagePath: row.storage_path,
      sourceUrl: row.source_url,
      archivedAt: row.archived_at,
    },
  };
}

export function listArchivedFilings(db: DatabaseSync): ArchivedFilingRecord[] {
  const rows = db
    .prepare(
      `SELECT archive_id, filing_id, doc_revision, doc_hash, pdf_hash, html_bytes, pdf_bytes,
              storage_path, source_url, archived_at
         FROM archived_filings
        ORDER BY archived_at ASC, filing_id ASC`
    )
    .all() as Array<{
    archive_id: string;
    filing_id: string;
    doc_revision: string;
    doc_hash: string;
    pdf_hash: string;
    html_bytes: number;
    pdf_bytes: number;
    storage_path: string;
    source_url: string;
    archived_at: string;
  }>;

  return rows.map((r) => ({
    archiveId: r.archive_id,
    filingId: r.filing_id,
    docRevision: r.doc_revision,
    docHash: r.doc_hash,
    pdfHash: r.pdf_hash,
    htmlBytes: r.html_bytes,
    pdfBytes: r.pdf_bytes,
    storagePath: r.storage_path,
    sourceUrl: r.source_url,
    archivedAt: r.archived_at,
  }));
}
