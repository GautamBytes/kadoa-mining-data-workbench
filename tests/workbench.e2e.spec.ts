import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to get free port'));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        const data = (await res.json()) as { ok?: boolean; workerRunning?: boolean };
        if (data.ok && data.workerRunning) return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

async function spawnProdServer(dbPath: string, archiveDir: string) {
  const entry = path.resolve(process.cwd(), 'dist', 'server', 'server', 'index.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`Production server build missing at ${entry}. Run "npm run build" first.`);
  }
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [entry], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: dbPath,
      ARCHIVE_DIR: archiveDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForHealth(url);
  return { proc, url };
}

async function stopProdServer(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      resolve();
    }, 2500);
  });
}

let tmpDir: string;
let serverProc: ChildProcess;
let baseUrl: string;

test.beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadoa-e2e-'));
  const started = await spawnProdServer(
    path.join(tmpDir, 'e2e.db'),
    path.join(tmpDir, 'archives')
  );
  serverProc = started.proc;
  baseUrl = started.url;
});

test.afterAll(async () => {
  await stopProdServer(serverProc);
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function attachNetworkAndErrorGuards(page: import('@playwright/test').Page) {
  const outbound: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('request', (req) => {
    const url = req.url();
    if (
      !url.startsWith('http://127.0.0.1') &&
      !url.startsWith('http://localhost') &&
      !url.startsWith('data:') &&
      !url.startsWith('blob:')
    ) {
      outbound.push(url);
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  return { outbound, consoleErrors, pageErrors };
}

test('Flow 1: Durable Workflow Triggers survives worker restart, replay, and mid-claim crash', async ({
  page,
}) => {
  const guards = attachNetworkAndErrorGuards(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseUrl);

  await expect(page.getByTestId('triggers-screen')).toBeVisible();
  await expect(page.getByTestId('active-worker-badge')).toContainText('PID');

  await page.getByTestId('btn-run-baseline').click();
  await expect(page.getByTestId('baseline-skipped-count')).toHaveText('1');
  await expect(page.getByTestId('baseline-committed-count')).toHaveText('1');

  await page.getByTestId('btn-run-durable-burst').click();
  await expect(page.getByTestId('durable-queued-count')).toHaveText('1');
  await expect(page.getByTestId('durable-committed-count')).toHaveText('1');
  await expect(page.getByTestId('baseline-skipped-count')).toHaveText('1');

  const workerBefore = await page.getByTestId('active-worker-badge').textContent();

  await page.getByTestId('btn-restart-worker').click();
  await expect(page.getByTestId('durable-queued-count')).toHaveText('0');
  await expect(page.getByTestId('durable-committed-count')).toHaveText('2');
  await expect(page.getByTestId('durable-worker-pids-count')).toHaveText('2');
  const workerAfter = await page.getByTestId('active-worker-badge').textContent();
  expect(workerAfter).not.toBe(workerBefore);

  await page.getByTestId('btn-replay-trigger').click();
  await expect(page.getByTestId('durable-replays-count')).toHaveText('1');
  await expect(page.getByTestId('durable-committed-count')).toHaveText('2');

  await page.getByTestId('btn-midclaim-crash').click();
  await expect(page.getByTestId('midclaim-trigger-count')).toHaveText('2');
  await expect(page.getByTestId('midclaim-committed-count')).toHaveText('1');

  expect(guards.outbound).toEqual([]);
  expect(guards.consoleErrors).toEqual([]);
  expect(guards.pageErrors).toEqual([]);
});

test('Flow 2: Repair Verification Gate blocks rev2 despite green ordinary DQ and deduplicates rev3 delivery', async ({
  page,
}) => {
  const guards = attachNetworkAndErrorGuards(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseUrl);
  await page.getByTestId('tab-repair').click();
  await expect(page.getByTestId('repair-screen')).toBeVisible();

  await expect(page.getByTestId('published-job-id')).toHaveText('job_andr_q2_baseline_01');
  await expect(page.getByTestId('published-cu-kt')).toHaveText('192.0 kt');

  await page.getByTestId('btn-eval-rev1').click();
  await expect(page.getByTestId('active-verdict-badge')).toHaveText('FAILED_EXTRACT');

  await page.getByTestId('btn-eval-rev2').click();
  await expect(page.getByTestId('active-verdict-badge')).toHaveText('BLOCKED');
  await expect(page.getByTestId('ordinary-dq-status')).toHaveText('PASS');
  await expect(page.getByTestId('semantic-gate-status')).toHaveText('BLOCKED');
  await expect(page.getByTestId('source-column-badge')).toContainText('Payable Cu (kt)');
  await expect(page.getByTestId('published-job-id')).toHaveText('job_andr_q2_baseline_01');
  await expect(page.getByTestId('rev2-delivery-count')).toHaveText('0');

  await page.getByTestId('btn-try-publish-rev2').click();
  await expect(page.getByTestId('repair-feedback')).toContainText('Server blocked publish of rev2');
  await expect(page.getByTestId('rev2-delivery-count')).toHaveText('0');
  await expect(page.getByTestId('published-cu-kt')).toHaveText('192.0 kt');

  await page.getByTestId('btn-eval-rev3').click();
  await expect(page.getByTestId('active-verdict-badge')).toHaveText('PASSED');
  await expect(page.getByTestId('source-column-badge')).toContainText('Contained Cu (kt)');

  await page.getByTestId('btn-publish-rev3').click();
  await expect(page.getByTestId('published-job-id')).toHaveText('job_andr_q3_rev3');
  await expect(page.getByTestId('published-cu-kt')).toHaveText('200.0 kt');
  await expect(page.getByTestId('delivery-sync-status')).toHaveText('DELIVERED (rev3)');
  await expect(page.getByTestId('total-delivery-count')).toHaveText('2');

  await page.getByTestId('btn-publish-rev3').click();
  await expect(page.getByTestId('repair-feedback')).toContainText('deduplicated');
  await expect(page.getByTestId('total-delivery-count')).toHaveText('2');

  expect(guards.outbound).toEqual([]);
  expect(guards.pageErrors).toEqual([]);
});

test('Flow 2B (Outage & Restart Recovery): Repair UI surfaces pending/retryable delivery across server restart and deduplicates repeated retry', async ({
  page,
}) => {
  const guards = attachNetworkAndErrorGuards(page);
  const restartDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadoa-e2e-restart-'));
  const dbPath = path.join(restartDir, 'repair-restart.db');
  const archiveDir = path.join(restartDir, 'archives');

  let proc1: ChildProcess | null = null;
  let proc2: ChildProcess | null = null;

  try {
    const s1 = await spawnProdServer(dbPath, archiveDir);
    proc1 = s1.proc;

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(s1.url);
    await page.getByTestId('tab-repair').click();

    await page.getByTestId('btn-eval-rev2').click();
    await expect(page.getByTestId('active-verdict-badge')).toHaveText('BLOCKED');

    await page.getByTestId('btn-eval-rev3').click();
    await expect(page.getByTestId('active-verdict-badge')).toHaveText('PASSED');

    // Inject mock destination 503 outage and publish rev3
    await page.getByTestId('btn-toggle-outage').click();
    await expect(page.getByTestId('btn-toggle-outage')).toContainText('503 Outage');

    await page.getByTestId('btn-publish-rev3').click();
    await expect(page.getByTestId('published-job-id')).toHaveText('job_andr_q3_rev3');
    await expect(page.getByTestId('published-cu-kt')).toHaveText('200.0 kt');
    await expect(page.getByTestId('delivery-sync-status')).toHaveText('FAILED_RETRYABLE (rev3)');
    await expect(page.getByTestId('pending-delivery-banner')).toBeVisible();
    await expect(page.getByTestId('btn-retry-pending-delivery')).toBeVisible();
    await expect(page.getByTestId('total-delivery-count')).toHaveText('1');
    await expect(page.getByTestId('rev2-delivery-count')).toHaveText('0');

    // Verify no mobile overflow while pending delivery banner is active
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileMetrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(mobileMetrics.scrollWidth).toBeLessThanOrEqual(mobileMetrics.innerWidth);

    // Stop server #1 and restart server #2 against the EXACT SAME SQLite DB
    await stopProdServer(proc1);
    proc1 = null;

    const s2 = await spawnProdServer(dbPath, archiveDir);
    proc2 = s2.proc;

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(s2.url);
    await page.getByTestId('tab-repair').click();

    // Pending/retryable status and Retry Delivery action survive full restart
    await expect(page.getByTestId('published-job-id')).toHaveText('job_andr_q3_rev3');
    await expect(page.getByTestId('published-cu-kt')).toHaveText('200.0 kt');
    await expect(page.getByTestId('delivery-sync-status')).toHaveText('FAILED_RETRYABLE (rev3)');
    await expect(page.getByTestId('pending-delivery-banner')).toBeVisible();
    await expect(page.getByTestId('total-delivery-count')).toHaveText('1');

    // Click Retry Delivery -> succeeds once, clears pending banner
    await page.getByTestId('btn-retry-pending-delivery').click();
    await expect(page.getByTestId('pending-delivery-banner')).toHaveCount(0);
    await expect(page.getByTestId('delivery-sync-status')).toHaveText('DELIVERED (rev3)');
    await expect(page.getByTestId('total-delivery-count')).toHaveText('2');
    await expect(page.getByTestId('rev2-delivery-count')).toHaveText('0');

    // Repeat retry -> deduplicates cleanly at mock destination
    await page.getByTestId('btn-publish-rev3').click();
    await expect(page.getByTestId('repair-feedback')).toContainText('deduplicated');
    await expect(page.getByTestId('rev3-dedup-note')).toContainText('rev3 dupes blocked: 1');
    await expect(page.getByTestId('total-delivery-count')).toHaveText('2');

    expect(guards.outbound).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  } finally {
    await stopProdServer(proc1);
    await stopProdServer(proc2);
    fs.rmSync(restartDir, { recursive: true, force: true });
  }
});

test('Flow 3: Point-in-Time Dataset Reconciliation pins October conflict snapshot against late amendment and rule updates', async ({
  page,
}) => {
  const guards = attachNetworkAndErrorGuards(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseUrl);
  await page.getByTestId('tab-reconciliation').click();
  await expect(page.getByTestId('reconciliation-screen')).toBeVisible();

  await expect(page.getByTestId('raw-union-kt')).toHaveText('274.0 kt');
  await expect(page.getByTestId('latest-status-badge')).toHaveText('CONFLICT_WITHHELD');
  await expect(page.getByTestId('backtest-status-badge')).toHaveText('CONFLICT_WITHHELD');

  await page.getByTestId('btn-save-october-snapshot').click();
  await expect(page.getByTestId('snapshot-pinned-status')).toHaveText('CONFLICT_WITHHELD');
  await expect(page.getByTestId('snapshot-comparable')).toHaveText('200.0 vs 185.0 kt');
  await expect(page.getByTestId('snapshot-rule-version')).toHaveText('recon-v1.0.0');

  await page.getByTestId('btn-ingest-amendment').click();
  await expect(page.getByTestId('raw-union-kt')).toHaveText('280.0 kt');
  await expect(page.getByTestId('latest-status-badge')).toHaveText('RECONCILED');
  await expect(page.getByTestId('latest-canonical-kt')).toHaveText('200.0 kt');
  await expect(page.getByTestId('lookahead-proof')).toBeVisible();

  await expect(page.getByTestId('backtest-status-badge')).toHaveText('CONFLICT_WITHHELD');
  await expect(page.getByTestId('snapshot-pinned-status')).toHaveText('CONFLICT_WITHHELD');
  await expect(page.getByTestId('snapshot-comparable')).toHaveText('200.0 vs 185.0 kt');

  await page.getByTestId('select-rule-version').selectOption('recon-v1.1.0');
  await expect(page.getByTestId('snapshot-rule-version')).toHaveText('recon-v1.0.0');
  await expect(page.getByTestId('snapshot-pinned-status')).toHaveText('CONFLICT_WITHHELD');

  expect(guards.outbound).toEqual([]);
  expect(guards.consoleErrors).toEqual([]);
  expect(guards.pageErrors).toEqual([]);
});

test('Responsive layouts (1440x900 desktop & 390x844 mobile) have zero horizontal page overflow and Reset works cleanly', async ({
  page,
}) => {
  const guards = attachNetworkAndErrorGuards(page);

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(baseUrl);

    for (const tabId of ['tab-triggers', 'tab-repair', 'tab-reconciliation'] as const) {
      await page.getByTestId(tabId).click();
      await page.waitForTimeout(100);
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        metrics.scrollWidth,
        `${tabId} overflowed horizontally at ${viewport.width}x${viewport.height}`
      ).toBeLessThanOrEqual(metrics.innerWidth);
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId('btn-reset-demo').click();
  await page.getByTestId('tab-triggers').click();
  await expect(page.getByTestId('durable-committed-count')).toHaveText('0');
  await expect(page.getByTestId('active-worker-badge')).toContainText('PID');

  expect(guards.outbound).toEqual([]);
  expect(guards.consoleErrors).toEqual([]);
  expect(guards.pageErrors).toEqual([]);
});

test('Direct navigation to Pipelines, cross-view state, and historical results after a correction', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(baseUrl + '/#pipelines');
  await expect(page.getByRole('heading', { name: 'Extraction review' })).toBeVisible();
  await page.getByTestId('btn-reset-demo').click();
  await page.getByTestId('btn-eval-rev1').click();
  await page.getByTestId('btn-eval-rev2').click();
  await expect(page.getByText('11% too low')).toBeInViewport();
  await expect(page.getByTestId('semantic-gate-status')).toBeInViewport();
  await page.getByTestId('btn-eval-rev3').click();
  await expect(page.getByText('11% too low')).toHaveCount(0);
  await page.getByTestId('btn-publish-rev3').click();
  await expect(page.getByTestId('published-cu-kt')).toHaveText('200.0 kt');

  await page.getByTestId('tab-triggers').click();
  await page.getByTestId('btn-run-baseline').click();
  await page.getByTestId('btn-run-durable-burst').click();
  await expect(page.getByTestId('durable-lane').getByText('Saved to disk')).toBeInViewport();
  await page.getByTestId('btn-restart-worker').click();
  await page.getByTestId('btn-replay-trigger').click();
  await expect(page.getByTestId('durable-replays-count')).toHaveText('1');
  await expect(page.getByTestId('durable-lane').getByText('74.0 kt')).toBeInViewport();

  await page.getByTestId('tab-reconciliation').click();
  await page.getByTestId('btn-save-october-snapshot').click();
  await page.getByTestId('btn-ingest-amendment').click();
  await expect(page.getByTestId('latest-canonical-kt')).toHaveText('200.0 kt');
  await expect(page.getByText('Overstatement avoided')).toBeInViewport();
  await expect(page.getByTestId('lookahead-proof')).toBeInViewport();
  await page.getByTestId('october-backtest-card').click();
  await expect(page.getByTestId('backtest-canonical-kt')).toHaveText('Withheld');
  await expect(page.getByTestId('raw-union-kt')).toHaveText('274.0 kt');
  await page.getByTestId('latest-reconciled-card').click();
  await expect(page.getByTestId('raw-union-kt')).toHaveText('280.0 kt');
  await page.getByRole('button', { name: 'Use dark theme' }).click();
  await expect(page.getByRole('button', { name: 'Use light theme' })).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('durable-committed-count')).toHaveText('2');
  await page.getByTestId('btn-reset-demo').click();
  await expect(page.getByTestId('durable-committed-count')).toHaveText('0');
  await page.getByTestId('tab-repair').click();
  await expect(page.getByTestId('published-cu-kt')).toHaveText('192.0 kt');
});
