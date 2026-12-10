import { getArchiveDir, getDefaultDbPath, openDatabase, resetDatabase, seedDatabase } from './db.js';

const command = process.argv[2] ?? 'seed';
const dbPath = getDefaultDbPath();
const archiveDir = getArchiveDir(dbPath);
const db = openDatabase(dbPath);

try {
  if (command === 'reset') {
    resetDatabase(db, archiveDir);
    console.log(`Reset and reseeded SQLite WAL database at ${dbPath}`);
  } else if (command === 'seed') {
    seedDatabase(db, archiveDir);
    console.log(`Seeded SQLite WAL database at ${dbPath}`);
  } else {
    console.error(`Unknown command "${command}". Use "seed" or "reset".`);
    process.exitCode = 1;
  }
} finally {
  db.close();
}
