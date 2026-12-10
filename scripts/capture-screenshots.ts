import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

const MAC_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function resolveExecutable(): string | undefined {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (override) return override;
  if (fs.existsSync(MAC_CHROME_PATH)) return MAC_CHROME_PATH;
  return undefined;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Could not bind free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        const j = (await res.json()) as { ok?: boolean; workerRunning?: boolean };
        if (j.ok && j.workerRunning) return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('Server health check timed out');
}

async function main(): Promise<void> {
  const root = process.cwd();
  const entry = path.join(root, 'dist', 'server', 'server', 'index.js');
  const shotsDir = path.join(root, 'docs', 'screenshots');
  fs.mkdirSync(shotsDir, { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadoa-shots-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const serverProc = spawn(process.execPath, [entry], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: path.join(tmpDir, 'shots.db'),
      ARCHIVE_DIR: path.join(tmpDir, 'archives'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const executablePath = resolveExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    await waitForHealth(baseUrl);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Durable Triggers: show baseline skip vs durable restart + replay + mid-claim crash proof
    await page.getByTestId('btn-run-baseline').click();
    await page.getByTestId('baseline-skipped-count').waitFor();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="baseline-skipped-count"]')?.textContent === '1'
    );
    await page.getByTestId('btn-run-durable-burst').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="durable-queued-count"]')?.textContent === '1'
    );
    await page.getByTestId('btn-restart-worker').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="durable-committed-count"]')?.textContent === '2'
    );
    await page.getByTestId('btn-replay-trigger').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="durable-replays-count"]')?.textContent === '1'
    );
    await page.getByTestId('btn-midclaim-crash').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="midclaim-committed-count"]')?.textContent === '1'
    );
    await page.waitForTimeout(220);
    await page.screenshot({
      path: path.join(shotsDir, '01-durable-triggers.png'),
      fullPage: true,
    });

    // 2. Repair Verification Gate: capture the signature moment (rev2 ordinary DQ PASS vs semantic BLOCKED, 0 deliveries)
    await page.getByTestId('tab-repair').click();
    await page.getByTestId('btn-eval-rev1').click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="active-verdict-badge"]')?.textContent ===
        'FAILED_EXTRACT'
    );
    await page.getByTestId('btn-eval-rev2').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="active-verdict-badge"]')?.textContent === 'BLOCKED'
    );
    await page.waitForTimeout(220);
    await page.screenshot({
      path: path.join(shotsDir, '02-repair-verification.png'),
      fullPage: true,
    });

    // Also capture post-rev3 clean publish proof
    await page.getByTestId('btn-eval-rev3').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="active-verdict-badge"]')?.textContent === 'PASSED'
    );
    await page.getByTestId('btn-publish-rev3').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="published-cu-kt"]')?.textContent === '200.0 kt'
    );
    await page.waitForTimeout(220);
    await page.screenshot({
      path: path.join(shotsDir, '02b-repair-published-rev3.png'),
      fullPage: true,
    });

    // 3. Point-in-Time Reconciliation: save October snapshot -> make PMET v2 available -> show reconciled Latest vs pinned Conflict Oct snapshot
    await page.getByTestId('tab-reconciliation').click();
    await page.getByTestId('btn-save-october-snapshot').click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="snapshot-pinned-status"]')?.textContent ===
        'CONFLICT_WITHHELD'
    );
    await page.getByTestId('btn-ingest-amendment').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="latest-status-badge"]')?.textContent === 'RECONCILED'
    );
    await page.waitForTimeout(220);
    await page.screenshot({
      path: path.join(shotsDir, '03-pit-reconciliation.png'),
      fullPage: true,
    });

    console.log(`Captured fresh screenshots in ${shotsDir}`);
  } finally {
    await browser.close();
    if (serverProc.exitCode === null) {
      await new Promise<void>((resolve) => {
        serverProc.once('exit', () => resolve());
        serverProc.kill('SIGTERM');
        setTimeout(() => {
          if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
          resolve();
        }, 2000);
      });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
