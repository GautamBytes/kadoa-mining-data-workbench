# Cordillera Mining Data Workbench

An independent Kadoa-inspired prototype that tests how financial data pipelines handle changes in source documents, worker failures and late corrections. It uses React, TypeScript, Node.js and SQLite.

## Run locally

Use Node.js 22.15 or later.

```sh
npm ci
npm run build
npm start
```

Open [the workbench](http://127.0.0.1:4310/#pipelines). Choose **Reset demo** to restore the initial data. Set `PORT` and `DB_PATH` to override the port and SQLite file path.

The app runs on loopback with synthetic HTML and PDF filings and a simulated delivery destination. It needs no API keys.

## Workflows

- **Pipelines** checks a parser repair against column headers and a previous quarter. In the sample filing, reading payable copper instead of contained copper returns 178 kt instead of 200 kt. Four ordinary checks pass, but the source checks block publication. The previous result stays available until the corrected parser passes.
- **Monitors** compares skipping a filing while a worker is busy with saving it in a persistent queue. Restarting the Node.js worker recovers queued work from archived documents. A unique key based on the processing lane, filing, revision and content hash prevents duplicate results.
- **Datasets** compares two reports on the same mine. Andes reports the whole mine, while Pacific reports its 40% share. The initial figures imply conflicting totals of 200 kt and 185 kt. A correction resolves the conflict on October 19. The October 18 snapshot still excludes it because the cutoff uses `first_available_at`.

## Tests

```sh
npm run typecheck
npm test
npm run test:e2e
```

Run the build before testing. The integration suite uses disposable databases and covers worker recovery, parser verification, delivery retries and snapshot consistency. The browser suite also checks navigation, reset and mobile layout.

Playwright uses `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` when set, then the standard macOS Chrome installation, then Playwright Chromium. Install Chromium with `npx playwright install chromium` if needed.
