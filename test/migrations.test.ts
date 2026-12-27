import { describe, expect, it } from 'vitest';
import { migrationIssues, migrationsIn } from '../src/migrations.js';

const alembic = (revision: string, down: string | null) => `revision = "${revision}"\ndown_revision = ${down === null ? 'None' : `"${down}"`}\n`;
const V = 'backend/alembic/versions';
const M = 'backend/Notes.Api/Data/Migrations';
const J = 'backend/src/main/resources/db/migration';

/** Issues with `added` on top of `starter` */
const issues = (starter: Record<string, string>, added: Record<string, string>) => migrationIssues({ ...starter, ...added }, Object.keys(starter));

describe('migration order', () => {
  it('sorts by the number in the name and leaves other files out', () => {
    expect(migrationsIn(['db/migrations/10_b.sql', 'db/migrations/9_a.sql']).map(({ name }) => name)).toEqual(['9_a.sql', '10_b.sql']);
    const paths = [`${J}/V10__b.sql`, `${J}/V9__a.sql`, `${J}/R__views.sql`, 'db/seed.sql', 'backend/src/app.ts', `${V}/__init__.py`, `${M}/NotesDbModelSnapshot.cs`];
    expect(migrationsIn(paths).map(({ name }) => name)).toEqual(['V9__a.sql', 'V10__b.sql']);
  });

  it('accepts several new migrations numbered after the last one, on every stack', () => {
    expect(issues({ 'db/migrations/001_a.sql': '' }, { 'db/migrations/002_b.sql': '', 'db/migrations/003_c.sql': '' })).toEqual([]);
    // By number, whatever the count of digits: the stack's script runs 9 before 10 too
    expect(issues({ 'db/migrations/9_a.sql': '' }, { 'db/migrations/10_b.sql': '', 'db/migrations/11_c.sql': '' })).toEqual([]);
    expect(issues({ [`${J}/V9__a.sql`]: '' }, { [`${J}/V10__b.sql`]: '', [`${J}/V11__c.sql`]: '' })).toEqual([]);
    expect(issues({ [`${V}/0001_a.py`]: alembic('0001', null) }, { [`${V}/0002_b.py`]: alembic('0002', '0001'), [`${V}/0003_c.py`]: alembic('0003', '0002') })).toEqual([]);
    expect(issues({ [`${M}/20261120065754_A.cs`]: '' }, { [`${M}/20261120065755_B.cs`]: '', [`${M}/20261120065755_B.Designer.cs`]: '[Migration("20261120065755_B")]' })).toEqual([]);
  });

  it('refuses a missing, repeated or too low number', () => {
    const starter = { 'db/migrations/001_a.sql': '', 'db/migrations/003_c.sql': '' };
    expect(issues(starter, { 'db/migrations/add_email.sql': '' })[0]).toMatch(/starts with its number/);
    expect(issues(starter, { 'db/migrations/003_d.sql': '' })[0]).toMatch(/003_c\.sql already has this number/);
    expect(issues(starter, { 'db/migrations/002_b.sql': '' })[0]).toMatch(/higher than the last/);
    expect(issues(starter, { 'db/migrations/004_d.sql': '', 'db/migrations/004_e.sql': '' })[0]).toMatch(/already has this number/);
  });

  it('refuses names a tool would run in another order than their numbers', () => {
    const starter = { [`${V}/0001_a.py`]: alembic('0001', null) };
    expect(issues(starter, { [`${V}/0002_b.py`]: alembic('0002', '0001'), [`${V}/0003_c.py`]: alembic('0003', '0001') })).toEqual([expect.stringMatching(/0003_c\.py: down_revision must be "0002"/)]);
    expect(issues({ [`${M}/20261120065754_A.cs`]: '' }, { [`${M}/20261120065755_B.cs`]: '', [`${M}/20261120065755_B.Designer.cs`]: '[Migration("20261120065700_B")]' })[0]).toMatch(/must say "20261120065755_B"/);
  });

  it('judges only new files, and follows a starter whose Alembic names have no numbers', () => {
    const starter = { [`${V}/ab12_a.py`]: alembic('ab12', null), [`${V}/cd34_b.py`]: alembic('cd34', 'ab12') };
    expect(issues(starter, {})).toEqual([]);
    expect(issues(starter, { [`${V}/0001_c.py`]: 'revision: str = "0001"\ndown_revision: Union[str, None] = "cd34"\n' })).toEqual([]);
    // With no starter (a codebank's own check), every file is judged
    expect(migrationIssues(starter).length).toBe(2);
  });
});
