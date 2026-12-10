import fs from 'node:fs';
import path from 'node:path';
import express, { type Express } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import type { ParserRevisionId, TriggerLane } from '../shared/types.js';
import type { MockDestinationServer } from '../simulators/mockDestination.js';
import { getFixturesDir, loadFixtureManifest, resetDatabase, resolveRepoRoot } from './db.js';
import {
  CutoffValidationError,
  evaluateReconciliation,
  getReconciliationState,
  ingestLateAmendment,
  resolveCutoffInstant,
  saveAsOfSnapshot,
  setActiveReconciliationRule,
} from './reconciliationEngine.js';
import {
  evaluateParserRevision,
  getRepairState,
  publishVerifiedRevision,
  retryDeliveryIntent,
} from './repairEngine.js';
import {
  getTriggersState,
  replayFilingTrigger,
  restartWorkerAndDrainQueue,
  runBaselineSkipBurst,
  runDurableBurstQueued,
  runMidClaimCrashRecovery,
  type WorkerManager,
} from './triggerEngine.js';

export interface AppDependencies {
  db: DatabaseSync;
  archiveDir: string;
  irBaseUrl: string;
  mockDestinationBaseUrl: string;
  mockDestination?: MockDestinationServer;
  workerManager: WorkerManager;
}

function readOptionalQueryCutoff(query: express.Request['query']): unknown {
  if (!Object.prototype.hasOwnProperty.call(query, 'cutoffUtc')) {
    return undefined;
  }
  return query.cutoffUtc;
}

export function createApp(deps: AppDependencies): Express {
  const { db, archiveDir, irBaseUrl, mockDestinationBaseUrl, mockDestination, workerManager } =
    deps;
  const app = express();
  app.use(express.json());

  const isOutageActive = () => (mockDestination ? mockDestination.getOutageStatus() !== null : false);

  const fixturesDir = getFixturesDir();
  app.use('/fixtures', express.static(fixturesDir));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      irBaseUrl,
      mockDestinationBaseUrl,
      mockDestinationOutage: isOutageActive(),
      activeWorkerId: workerManager.getActiveWorkerId(),
      workerRunning: workerManager.isRunning(),
    });
  });

  app.get('/api/manifest', (_req, res) => {
    res.json(loadFixtureManifest());
  });

  app.post('/api/reset', async (_req, res, next) => {
    try {
      await workerManager.stopWorker('Resetting workbench state');
      mockDestination?.setOutageStatus(null);
      resetDatabase(db, archiveDir);
      await workerManager.spawnWorker();
      res.json({
        ok: true,
        triggers: getTriggersState(db),
        repair: getRepairState(db, isOutageActive()),
        reconciliation: getReconciliationState(db),
      });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================================
  // Demo 1: Durable Workflow Triggers
  // ==========================================================
  app.get('/api/triggers/state', (_req, res) => {
    res.json(getTriggersState(db));
  });

  app.post('/api/triggers/baseline-burst', async (_req, res, next) => {
    try {
      const state = await runBaselineSkipBurst(db, archiveDir, irBaseUrl);
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/triggers/durable-burst', async (_req, res, next) => {
    try {
      const state = await runDurableBurstQueued(db, archiveDir, irBaseUrl, workerManager);
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/triggers/restart-worker', async (_req, res, next) => {
    try {
      const state = await restartWorkerAndDrainQueue(db, workerManager);
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/triggers/replay', (req, res, next) => {
    try {
      const { lane = 'durable_outbox', filingKey = 'PMET_Q3_2026_v1' } = req.body as {
        lane?: TriggerLane;
        filingKey?: string;
      };
      const result = replayFilingTrigger(db, lane, filingKey);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/triggers/midclaim-crash', async (_req, res, next) => {
    try {
      const result = await runMidClaimCrashRecovery(db, archiveDir, irBaseUrl, workerManager);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ==========================================================
  // Demo 2: Repair Verification Gate
  // ==========================================================
  app.get('/api/repair/state', (_req, res) => {
    res.json(getRepairState(db, isOutageActive()));
  });

  app.post('/api/repair/destination-outage', (req, res) => {
    const body = (req.body ?? {}) as { outageEnabled?: boolean; httpStatus?: number };
    if (typeof body.outageEnabled !== 'boolean') {
      res.status(400).json({ error: 'outageEnabled boolean is required' });
      return;
    }
    const status = body.outageEnabled ? (body.httpStatus ?? 503) : null;
    mockDestination?.setOutageStatus(status);
    res.json(getRepairState(db, isOutageActive()));
  });

  app.post('/api/repair/evaluate', (req, res, next) => {
    try {
      const { revisionId } = (req.body ?? {}) as { revisionId?: ParserRevisionId };
      if (!revisionId || !['rev1', 'rev2', 'rev3'].includes(revisionId)) {
        res.status(400).json({ error: 'revisionId must be rev1, rev2, or rev3' });
        return;
      }
      const verification = evaluateParserRevision(db, revisionId);
      res.json({ verification, state: getRepairState(db, isOutageActive()) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/repair/publish', async (req, res, next) => {
    try {
      const { revisionId } = (req.body ?? {}) as { revisionId?: ParserRevisionId };
      if (!revisionId || !['rev1', 'rev2', 'rev3'].includes(revisionId)) {
        res.status(400).json({ error: 'revisionId must be rev1, rev2, or rev3' });
        return;
      }
      const result = await publishVerifiedRevision(
        db,
        mockDestinationBaseUrl,
        revisionId,
        isOutageActive()
      );
      res.status(result.httpStatus).json(result);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode;
      if (status === 409) {
        res.status(409).json({
          error: (err as Error).message,
          state: getRepairState(db, isOutageActive()),
        });
        return;
      }
      next(err);
    }
  });

  app.post('/api/repair/retry-delivery', async (req, res, next) => {
    try {
      const { deliveryKey, revisionId } = (req.body ?? {}) as {
        deliveryKey?: string;
        revisionId?: ParserRevisionId;
      };
      const result = await retryDeliveryIntent(
        db,
        mockDestinationBaseUrl,
        { deliveryKey, revisionId },
        isOutageActive()
      );
      res.status(result.httpStatus).json(result);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode;
      if (status === 404) {
        res.status(404).json({
          error: (err as Error).message,
          state: getRepairState(db, isOutageActive()),
        });
        return;
      }
      next(err);
    }
  });

  // ==========================================================
  // Demo 3: Point-in-Time Dataset Reconciliation
  // ==========================================================
  app.get('/api/reconciliation/state', (req, res, next) => {
    try {
      const rawCutoff = readOptionalQueryCutoff(req.query);
      res.json(getReconciliationState(db, rawCutoff));
    } catch (err) {
      if (err instanceof CutoffValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  app.get('/api/reconciliation/backtest', (req, res, next) => {
    try {
      const rawCutoff = readOptionalQueryCutoff(req.query);
      const parsedCutoff = resolveCutoffInstant(rawCutoff);
      const ruleVersion =
        typeof req.query.ruleVersion === 'string' && req.query.ruleVersion.trim()
          ? req.query.ruleVersion.trim()
          : undefined;
      const available = evaluateReconciliation(db, {
        mode: 'AS_OF_AVAILABLE',
        cutoffUtc: parsedCutoff.canonicalUtc,
        ruleVersion,
      });
      const naivePublished = evaluateReconciliation(db, {
        mode: 'NAIVE_SOURCE_PUBLISHED_DIAGNOSTIC',
        cutoffUtc: parsedCutoff.canonicalUtc,
        ruleVersion,
      });
      res.json({
        cutoffUtc: parsedCutoff.canonicalUtc,
        available,
        naivePublished,
      });
    } catch (err) {
      if (err instanceof CutoffValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  app.post('/api/reconciliation/snapshots', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        label?: string;
        cutoffUtc?: unknown;
        ruleVersion?: string;
      };
      const rawCutoff = Object.prototype.hasOwnProperty.call(body, 'cutoffUtc')
        ? body.cutoffUtc
        : undefined;
      const snapshot = saveAsOfSnapshot(db, {
        label: body.label,
        cutoffUtc: rawCutoff,
        ruleVersion: body.ruleVersion,
      });
      res.status(201).json({ snapshot, state: getReconciliationState(db) });
    } catch (err) {
      if (err instanceof CutoffValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  app.post('/api/reconciliation/amendment', (_req, res, next) => {
    try {
      const result = ingestLateAmendment(db);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/reconciliation/rule', (req, res, next) => {
    try {
      const { ruleVersion } = (req.body ?? {}) as { ruleVersion?: string };
      if (!ruleVersion) {
        res.status(400).json({ error: 'ruleVersion is required' });
        return;
      }
      const state = setActiveReconciliationRule(db, ruleVersion);
      res.json(state);
    } catch (err) {
      if (err instanceof CutoffValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  const clientDist = path.join(resolveRepoRoot(), 'dist', 'client');
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get(/^(?!\/api\/|\/fixtures\/).*/, (_req, res) => {
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  app.use(
    (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const statusCode = (err as Error & { statusCode?: number })?.statusCode;
      const message = err instanceof Error ? err.message : String(err);
      res.status(statusCode && statusCode >= 400 && statusCode < 600 ? statusCode : 500).json({
        error: message,
      });
    }
  );

  return app;
}
