import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { startLoopbackIrServer } from '../simulators/irServer.js';
import {
  startMockDestinationServer,
  type MockDestinationServer,
} from '../simulators/mockDestination.js';
import { createApp } from './app.js';
import { getArchiveDir, getDefaultDbPath, openDatabase, seedDatabase } from './db.js';
import { WorkerManager } from './triggerEngine.js';

export interface RunningWorkbench {
  port: number;
  baseUrl: string;
  irBaseUrl: string;
  mockDestinationBaseUrl: string;
  mockDestination: MockDestinationServer;
  dbPath: string;
  archiveDir: string;
  workerManager: WorkerManager;
  close: () => Promise<void>;
}

export async function startWorkbenchServer(options?: {
  port?: number;
  dbPath?: string;
  archiveDir?: string;
  mockDestinationBaseUrl?: string;
}): Promise<RunningWorkbench> {
  const dbPath = options?.dbPath ?? getDefaultDbPath();
  const archiveDir = options?.archiveDir ?? getArchiveDir(dbPath);
  const port = options?.port ?? Number(process.env.PORT ?? 4310);

  const db = openDatabase(dbPath);
  seedDatabase(db, archiveDir);

  const irServer = await startLoopbackIrServer(0);
  const mockDestination = await startMockDestinationServer(db, 0);
  const effectiveMockDestUrl = options?.mockDestinationBaseUrl ?? mockDestination.baseUrl;

  const workerManager = new WorkerManager(db, dbPath, archiveDir);
  await workerManager.spawnWorker();

  const app = createApp({
    db,
    archiveDir,
    irBaseUrl: irServer.baseUrl,
    mockDestinationBaseUrl: effectiveMockDestUrl,
    mockDestination,
    workerManager,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind workbench HTTP server');
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await workerManager.stopWorker('Server shutdown');
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await mockDestination.close();
    await irServer.close();
    try {
      db.close();
    } catch {
      // ignore
    }
  };

  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    irBaseUrl: irServer.baseUrl,
    mockDestinationBaseUrl: effectiveMockDestUrl,
    mockDestination,
    dbPath,
    archiveDir,
    workerManager,
    close,
  };
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  startWorkbenchServer()
    .then((wb) => {
      console.log(`Kadoa-inspired Mining Data Workbench listening on ${wb.baseUrl}`);
      console.log(`  DB: ${wb.dbPath}`);
      console.log(`  Loopback IR server: ${wb.irBaseUrl}`);
      console.log(`  Mock Snowflake destination: ${wb.mockDestinationBaseUrl}`);
      console.log(`  Active worker: ${wb.workerManager.getActiveWorkerId()}`);

      const handleSignal = async () => {
        await wb.close();
        process.exit(0);
      };
      process.on('SIGTERM', () => void handleSignal());
      process.on('SIGINT', () => void handleSignal());
    })
    .catch((err) => {
      console.error('Failed to start workbench server:', err);
      process.exit(1);
    });
}
