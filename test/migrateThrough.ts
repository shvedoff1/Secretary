import { readFileSync, readdirSync } from 'node:fs';
import type Database from 'better-sqlite3';

// Build a real historical schema so later migrations can reference all tables.
export function migrateThrough(db: Database.Database, version: number) {
  const dir = new URL('../src/db/migrations/', import.meta.url);
  db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    const n = parseInt(file, 10);
    if (n > version) break;
    db.exec(readFileSync(new URL(file, dir), 'utf8'));
    db.prepare('INSERT INTO schema_version VALUES (?)').run(n);
  }
}
