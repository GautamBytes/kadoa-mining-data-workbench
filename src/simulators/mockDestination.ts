import http from 'node:http';
import express from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { makeDeterministicId, runInTransaction } from '../server/db.js';
import type { MockDestinationDelivery, ParserRevisionId } from '../shared/types.js';

export interface MockDestinationServer {
  baseUrl: string;
  port: number;
  setOutageStatus: (httpStatus: number | null) => void;
  getOutageStatus: () => number | null;
  close: () => Promise<void>;
}

export interface DeliverPayload {
  deliveryKey: string;
  destination: 'MOCK_SNOWFLAKE' | 'MOCK_WEBHOOK';
  workflowId: string;
  jobId: string;
  revisionId: ParserRevisionId;
  containedCuKt: number;
  rowCount: number;
}

export interface DeliverOutcome {
  status: 'DELIVERED' | 'DEDUPLICATED';
  delivery: MockDestinationDelivery;
}

/**
 * Transactional, idempotent delivery handler shared by the loopback mock destination server.
 * Deduplicates strictly on delivery_key inside SQLite so retry storms never create duplicate
 * Snowflake rows or webhook notifications.
 */
export function recordDestinationDelivery(
  db: DatabaseSync,
  payload: DeliverPayload
): DeliverOutcome {
  return runInTransaction(db, () => {
    const existing = db
      .prepare(
        `SELECT delivery_id, delivery_key, destination, workflow_id, job_id, revision_id,
                contained_cu_kt, row_count, duplicate_attempts_blocked, delivered_at
           FROM mock_destination_deliveries
          WHERE delivery_key = ?`
      )
      .get(payload.deliveryKey) as
      | {
          delivery_id: string;
          delivery_key: string;
          destination: 'MOCK_SNOWFLAKE' | 'MOCK_WEBHOOK';
          workflow_id: string;
          job_id: string;
          revision_id: ParserRevisionId;
          contained_cu_kt: number;
          row_count: number;
          duplicate_attempts_blocked: number;
          delivered_at: string;
        }
      | undefined;

    const now = new Date().toISOString();

    if (existing) {
      const nextBlocked = existing.duplicate_attempts_blocked + 1;
      db.prepare(
        `UPDATE mock_destination_deliveries
            SET duplicate_attempts_blocked = ?
          WHERE delivery_key = ?`
      ).run(nextBlocked, payload.deliveryKey);

      db.prepare(
        `INSERT INTO delivery_audit_log (delivery_key, revision_id, outcome, detail, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        payload.deliveryKey,
        payload.revisionId,
        'DEDUPLICATED',
        `Duplicate delivery attempt #${nextBlocked} ignored by mock destination (delivery_key already committed).`,
        now
      );

      return {
        status: 'DEDUPLICATED',
        delivery: {
          deliveryId: existing.delivery_id,
          deliveryKey: existing.delivery_key,
          destination: existing.destination,
          workflowId: existing.workflow_id,
          jobId: existing.job_id,
          revisionId: existing.revision_id,
          containedCuKt: existing.contained_cu_kt,
          rowCount: existing.row_count,
          duplicateAttemptsBlocked: nextBlocked,
          deliveredAt: existing.delivered_at,
        },
      };
    }

    const deliveryId = makeDeterministicId('dlv', payload.deliveryKey);
    db.prepare(
      `INSERT INTO mock_destination_deliveries (
        delivery_id, delivery_key, destination, workflow_id, job_id, revision_id,
        contained_cu_kt, row_count, duplicate_attempts_blocked, delivered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    ).run(
      deliveryId,
      payload.deliveryKey,
      payload.destination,
      payload.workflowId,
      payload.jobId,
      payload.revisionId,
      payload.containedCuKt,
      payload.rowCount,
      now
    );

    db.prepare(
      `INSERT INTO delivery_audit_log (delivery_key, revision_id, outcome, detail, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(
      payload.deliveryKey,
      payload.revisionId,
      'DELIVERED',
      `Committed verified publication to ${payload.destination}: ${payload.containedCuKt.toFixed(1)} kt contained Cu (${payload.revisionId}, ${payload.jobId}).`,
      now
    );

    return {
      status: 'DELIVERED',
      delivery: {
        deliveryId,
        deliveryKey: payload.deliveryKey,
        destination: payload.destination,
        workflowId: payload.workflowId,
        jobId: payload.jobId,
        revisionId: payload.revisionId,
        containedCuKt: payload.containedCuKt,
        rowCount: payload.rowCount,
        duplicateAttemptsBlocked: 0,
        deliveredAt: now,
      },
    };
  });
}

export async function startMockDestinationServer(
  db: DatabaseSync,
  port = 0
): Promise<MockDestinationServer> {
  const app = express();
  app.use(express.json());

  let outageHttpStatus: number | null = null;

  app.get('/health', (_req, res) => {
    res.json({
      ok: outageHttpStatus === null,
      service: 'mock-snowflake-destination',
      outageHttpStatus,
    });
  });

  app.get('/mock-destination/control', (_req, res) => {
    res.json({ outageHttpStatus });
  });

  app.post('/mock-destination/control', (req, res) => {
    const body = req.body as { outageHttpStatus?: number | null };
    if (body.outageHttpStatus === null || body.outageHttpStatus === undefined) {
      outageHttpStatus = null;
    } else if (
      typeof body.outageHttpStatus === 'number' &&
      body.outageHttpStatus >= 400 &&
      body.outageHttpStatus <= 599
    ) {
      outageHttpStatus = Math.trunc(body.outageHttpStatus);
    } else {
      res.status(400).json({ error: 'outageHttpStatus must be null or an HTTP error status (400-599)' });
      return;
    }
    res.json({ outageHttpStatus });
  });

  app.post('/mock-destination/deliver', (req, res) => {
    if (outageHttpStatus !== null) {
      res.status(outageHttpStatus).json({
        error: `Mock Snowflake destination unavailable (simulated HTTP ${outageHttpStatus} outage).`,
      });
      return;
    }

    const body = req.body as Partial<DeliverPayload>;
    if (
      !body.deliveryKey ||
      !body.destination ||
      !body.workflowId ||
      !body.jobId ||
      !body.revisionId ||
      typeof body.containedCuKt !== 'number' ||
      typeof body.rowCount !== 'number'
    ) {
      res.status(400).json({ error: 'Invalid delivery payload' });
      return;
    }

    const result = recordDestinationDelivery(db, body as DeliverPayload);
    res.status(200).json(result);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to resolve mock destination port');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    setOutageStatus: (httpStatus: number | null) => {
      outageHttpStatus = httpStatus;
    },
    getOutageStatus: () => outageHttpStatus,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
