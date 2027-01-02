import { readFileSync } from 'node:fs';
import pg from 'pg';
import { migrate } from '../scripts/migrate.mjs';
import { pool } from '../src/db';

export { app } from '../src/server';
export const db = pool;

const url = process.env.DATABASE_URL;

/** The starting migrations the seed's reneplane-seed-after line names; undefined when it has no such line */
function startingMigrations(seed: string): string[] | undefined {
  for (const line of seed.split('\n').map((text) => text.trim())) {
    if (line && !line.startsWith('--')) return undefined;
    const names = /^--\s*reneplane-seed-after:(.*)$/.exec(line)?.[1];
    if (names !== undefined) return names.split(',').map((name) => name.trim()).filter(Boolean);
  }
  return undefined;
}

/**
 * A fresh database before each test, built as yours and the grader's are: the starting migrations, the
 * seed, then newer migrations (yours). Without the seed's line: every migration, then the seed.
 */
export async function resetDatabase() {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  } finally {
    await client.end();
  }
  const seed = readFileSync(new URL('../../db/seed.sql', import.meta.url), 'utf8');
  const log = () => undefined;
  await migrate(url, { log, only: startingMigrations(seed) });
  await pool.query(seed);
  await migrate(url, { log });
}
