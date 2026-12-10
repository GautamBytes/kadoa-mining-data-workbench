import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { getFixturesDir, loadFixtureManifest } from '../server/db.js';

export interface LoopbackIrServer {
  baseUrl: string;
  port: number;
  close: () => Promise<void>;
}

/**
 * Local loopback Investor Relations server serving deterministic HTML & PDF filing bytes
 * for Andes Resources (ANDR) and Pacific Metals (PMET).
 */
export async function startLoopbackIrServer(port = 0): Promise<LoopbackIrServer> {
  const app = express();
  const fixturesDir = getFixturesDir();

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'cordillera-ir-simulator' });
  });

  app.get('/ir/manifest', (_req, res) => {
    res.json(loadFixtureManifest());
  });

  app.get('/ir/filings/:key.html', (req, res) => {
    const manifest = loadFixtureManifest();
    const entry = manifest.filings.find((f) => f.key === req.params.key);
    if (!entry) {
      res.status(404).json({ error: `Filing HTML not found: ${req.params.key}` });
      return;
    }
    const filePath = path.join(fixturesDir, entry.htmlFile);
    const bytes = fs.readFileSync(filePath);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-Filing-Id', entry.filingId);
    res.setHeader('X-Doc-Revision', entry.docRevision);
    res.setHeader('X-Content-Sha256', entry.htmlSha256);
    res.send(bytes);
  });

  app.get('/ir/filings/:key.pdf', (req, res) => {
    const manifest = loadFixtureManifest();
    const entry = manifest.filings.find((f) => f.key === req.params.key);
    if (!entry) {
      res.status(404).json({ error: `Filing PDF not found: ${req.params.key}` });
      return;
    }
    const filePath = path.join(fixturesDir, entry.pdfFile);
    const bytes = fs.readFileSync(filePath);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${entry.pdfFile}"`);
    res.setHeader('X-Filing-Id', entry.filingId);
    res.setHeader('X-Doc-Revision', entry.docRevision);
    res.setHeader('X-Content-Sha256', entry.pdfSha256);
    res.send(bytes);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to resolve loopback IR server port');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
