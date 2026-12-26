import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';

// A throwaway agent home, and the system git (no download) for the tooling's git calls
const home = mkdtempSync(join(tmpdir(), 'reneplane-test-'));
process.env.RENEPLANE_HOME = home;
process.env.RENEPLANE_SYSTEM_GIT = '1';
const { checkCodebank, checkHidden, graderRunner } = await import('../src/codebank/check.js');
const { compileRelease, scratch } = await import('../src/codebank/compile.js');
const { gitFor } = await import('../src/codebank/repo.js');
const { loadCodebank, ProblemSpec } = await import('../src/codebank/spec.js');
const { openCodebank, ticketTrees } = await import('../src/codebank/tickets.js');
const { project } = await import('../src/codebank/project.js');
const { seedAfterOf } = await import('../src/codebank/seed.js');
const { writeDevSeeds } = await import('../src/codebank/devseed.js');
const { newProblem } = await import('../src/codebank/init.js');
const { layersOf } = await import('../src/codebank/layers.js');

const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Author', '-c', 'user.email=author@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const BUGGY = 'SELECT month, COUNT(*) AS orders FROM orders GROUP BY month;\n';
const FIXED = 'SELECT month, COUNT(DISTINCT id) AS orders FROM orders GROUP BY month ORDER BY month;\n';

const problemYaml = (id: string, branch: string, type: string, extra = '') =>
  `# ${id}: keep this comment\nid: ${id}\nslug: ${id.toLowerCase()}-report\nkind: sql\ntype: ${type}\ntitle: The ${id} report\ndifficulty: beginner\n${extra}branch: ${branch}\nstacks:\n  postgres: { allow: [answer.sql] }\nfiles:\n  answer.sql: "{stack}/answer.sql"\n  expected.json: example-output.json\nhidden: hidden/datasets.mjs\nsql: { columns: [month, orders] }\n`;

/** main: a one-stack SQL product with no tickets on it */
function base(): string {
  const root = mkdtempSync(join(tmpdir(), 'reneplane-tickets-'));
  roots.push(root);
  write(root, {
    '.gitattributes': '* text=auto eol=lf\n',
    'codebank.yaml': 'format: 1\nid: library\nname: Library\nstacks:\n  postgres: { adapter: sql, label: PostgreSQL 16, engine: postgres }\n',
    'stacks/postgres/schema.sql': 'CREATE TABLE orders (id int PRIMARY KEY, month text);\n',
    'stacks/postgres/seed.sql': "INSERT INTO orders VALUES (1, '2026-08');\n",
    'stacks/postgres/.reneplane/workspace.yaml':
      'version: 1\nname: library\nbranch: main\ndatabase:\n  engine: postgres\n  name: library\n  schema: schema.sql\n  seed: seed.sql\nservices: {}\ntest:\n  - name: The result\n    layer: database\n    sql: { answer: answer.sql, expected: expected.json }\n',
  });
  sh(root, 'init', '-q', '-b', 'main');
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', 'The base product');
  return root;
}

/** On the checked-out branch: a fix commit for `id` (the answer, and a view only the fix adds) */
function fix(root: string, id: string, round = 1): void {
  write(root, {
    [`problems/${id}/postgres/answer.sql`]: `${FIXED}${round > 1 ? `-- round ${round}\n` : ''}`,
    [`stacks/postgres/views/${id.toLowerCase()}.sql`]: `-- ${id}, round ${round}\n`,
  });
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', `${id}: fix ${round}`, '-m', `Reneplane-Problem: ${id}`);
}

/** On the checked-out branch: the tests commit (problems/<ID>/ with the buggy answer), then the fix */
function ticket(root: string, id: string, branch: string, options: { type?: string; extra?: string; fixed?: boolean } = {}): void {
  const type = options.type ?? branch.split('/')[0]!;
  write(root, {
    [`problems/${id}/problem.yaml`]: problemYaml(id, branch, type, options.extra ?? 'layers: [database]\n'),
    [`problems/${id}/brief.md`]: `# The ${id} report\n`,
    [`problems/${id}/example-output.json`]: '{"rows": []}\n',
    [`problems/${id}/hidden/datasets.mjs`]: "export const datasets = [{ id: 'empty', name: 'No orders', category: 'Edge cases', seed: '' }];\n",
    [`problems/${id}/postgres/answer.sql`]: BUGGY,
  });
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', `${id}: visible tests`, '-m', `Reneplane-Tests: ${id}`);
  if (options.fixed !== false) fix(root, id);
}

/**
 * NOTE-1 and NOTE-2 from main; NOTE-3 from NOTE-1 (option 1); NOTE-4 from NOTE-2 with NOTE-1 merged
 * in (option 2); NOTE-5, a bug, from NOTE-3 (a chain). Ends on main.
 */
function library(): string {
  const root = base();
  sh(root, 'switch', '-q', '-c', 'feature/NOTE-1', 'main');
  ticket(root, 'NOTE-1', 'feature/NOTE-1');
  sh(root, 'switch', '-q', '-c', 'feature/NOTE-2', 'main');
  ticket(root, 'NOTE-2', 'feature/NOTE-2');
  sh(root, 'switch', '-q', '-c', 'feature/NOTE-3', 'feature/NOTE-1');
  ticket(root, 'NOTE-3', 'feature/NOTE-3');
  sh(root, 'switch', '-q', '-c', 'feature/NOTE-4', 'feature/NOTE-2');
  sh(root, 'merge', '-q', '--no-edit', 'feature/NOTE-1');
  ticket(root, 'NOTE-4', 'feature/NOTE-4');
  sh(root, 'switch', '-q', '-c', 'bug/NOTE-5', 'feature/NOTE-3');
  ticket(root, 'NOTE-5', 'bug/NOTE-5');
  sh(root, 'switch', '-q', 'main');
  return root;
}

// Each test builds a repository with a few dozen commits: slow with git on Windows
const SLOW = { timeout: 180_000 };

const result = (report: { results: { id: string; status: string; detail?: string }[] }, id: string) => report.results.find((candidate) => candidate.id === id)!;

describe('tickets on their own branches', SLOW, () => {
  it('finds what each ticket builds on from the trailers on its branch', async () => {
    const root = library();
    const report = await checkCodebank({ root, level: 'quick', gitFor });
    expect(report.results.filter((candidate) => candidate.status === 'fail')).toEqual([]);
    expect(result(report, 'branches').detail).toBe('feature/NOTE-1, feature/NOTE-2, feature/NOTE-3, feature/NOTE-4, bug/NOTE-5');
    expect(result(report, 'main-clean').status).toBe('pass');
    expect(result(report, 'needs:NOTE-1').detail).toBe('nothing (branched from main)');
    expect(result(report, 'needs:NOTE-3').detail).toBe('NOTE-1');
    expect(result(report, 'needs:NOTE-4').detail).toBe('NOTE-1, NOTE-2');
    expect(result(report, 'needs:NOTE-5').detail).toBe('NOTE-3 (and through them NOTE-1)');

    // The release stores every dependency, the branch and the card's details
    const git = await gitFor(root);
    const work = scratch('reneplane-test-work-');
    const out = scratch('reneplane-test-out-');
    roots.push(work, out);
    const { codebank, base: main, tickets } = await openCodebank(root, git, work);
    const release = await compileRelease({ codebank, git, gitFor, work, base: main, tickets }, out, { release: 'v1' });
    const byId = Object.fromEntries(release.problems.map((problem) => [problem.id, problem]));
    expect(Object.keys(byId).sort()).toEqual(['NOTE-1', 'NOTE-2', 'NOTE-3', 'NOTE-4', 'NOTE-5']);
    expect(byId['NOTE-4']!.needs).toEqual(['NOTE-1', 'NOTE-2']);
    expect(byId['NOTE-5']!.needs).toEqual(['NOTE-1', 'NOTE-3']);
    expect(byId['NOTE-3']!.source).toEqual({ branch: 'feature/NOTE-3', commit: sh(root, 'rev-parse', 'feature/NOTE-3').trim() });
    expect(byId['NOTE-5']!).toMatchObject({ type: 'bug', priority: 'P1', estimateMinutes: 30, layers: ['database'] });
    expect(byId['NOTE-3']!.variants[0]!.referenceChanges).toEqual(['answer.sql', 'views/note-3.sql']);
  });

  it('builds the answer from main and the branch, and the starter without the ticket’s own fix', async () => {
    const root = library();
    // A later fix on main reaches every ticket
    write(root, { 'stacks/postgres/README.md': 'Later on main\n' });
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', 'A later commit on main');
    const git = await gitFor(root);
    const work = scratch('reneplane-test-work-');
    roots.push(work);
    const { codebank, tickets } = await openCodebank(root, git, work);
    const problem = tickets.problems.find((candidate) => candidate.spec.id === 'NOTE-3')!;
    const { answer, starter } = await ticketTrees(git, tickets, codebank, problem, work);
    const has = (tree: { root: string }, path: string) => existsSync(join(tree.root, ...path.split('/')));
    expect(has(answer, 'stacks/postgres/README.md')).toBe(true);
    expect(has(answer, 'stacks/postgres/views/note-3.sql')).toBe(true);
    expect(has(starter, 'stacks/postgres/views/note-3.sql')).toBe(false);
    // NOTE-1, which NOTE-3 builds on, stays finished in NOTE-3's starter
    expect(has(starter, 'stacks/postgres/views/note-1.sql')).toBe(true);
    expect(readFileSync(join(starter.root, 'problems/NOTE-3/postgres/answer.sql'), 'utf8')).toBe(BUGGY);
    expect(readFileSync(join(answer.root, 'problems/NOTE-3/postgres/answer.sql'), 'utf8')).toBe(FIXED);
  });

  it('warns about an older copy and a copied fix; allows a dependency’s tests without its fix', async () => {
    const root = library();
    // NOTE-1 gets a second fix after NOTE-3 took it in
    sh(root, 'switch', '-q', 'feature/NOTE-1');
    fix(root, 'NOTE-1', 2);
    // NOTE-6 starts from NOTE-2's tests commit, before its fix
    sh(root, 'switch', '-q', '-c', 'feature/NOTE-6', 'feature/NOTE-2~1');
    ticket(root, 'NOTE-6', 'feature/NOTE-6');
    // NOTE-7 takes NOTE-2 in as one squashed commit, without its trailers
    sh(root, 'switch', '-q', '-c', 'feature/NOTE-7', 'main');
    sh(root, 'merge', '-q', '--squash', 'feature/NOTE-2');
    sh(root, 'commit', '-q', '-m', 'Bring in the NOTE-2 report');
    ticket(root, 'NOTE-7', 'feature/NOTE-7');
    sh(root, 'switch', '-q', 'main');

    const report = await checkCodebank({ root, level: 'quick', gitFor });
    expect(result(report, 'needs:NOTE-3')).toMatchObject({ status: 'warn' });
    expect(result(report, 'needs:NOTE-3').detail).toMatch(/NOTE-3 has an older NOTE-1 \(missing [0-9a-f]{7} "NOTE-1: fix 2"\): merge feature\/NOTE-1 again/);
    // NOTE-6 may need NOTE-2's tests: still built on NOTE-2, and NOTE-2's later fix isn't "missing"
    expect(result(report, 'needs:NOTE-6')).toMatchObject({ status: 'pass', detail: "NOTE-2 (its tests only: NOTE-6's answer must pass them)" });
    expect(result(report, 'needs:NOTE-7')).toMatchObject({ status: 'warn' });
    expect(result(report, 'needs:NOTE-7').detail).toMatch(/^nothing .*NOTE-7 seems to contain NOTE-2's fix without its commits/);
  });

  it('refuses a cycle and a trailer naming a ticket that doesn’t exist', async () => {
    const root = library();
    sh(root, 'switch', '-q', '-c', 'feature/NOTE-8', 'main');
    ticket(root, 'NOTE-8', 'feature/NOTE-8');
    sh(root, 'switch', '-q', '-c', 'feature/NOTE-9', 'main');
    ticket(root, 'NOTE-9', 'feature/NOTE-9');
    sh(root, 'merge', '-q', '--no-edit', 'feature/NOTE-8');
    sh(root, 'switch', '-q', 'feature/NOTE-8');
    sh(root, 'merge', '-q', '--no-edit', 'feature/NOTE-9');
    sh(root, 'switch', '-q', '-c', 'feature/NOTE-10', 'main');
    ticket(root, 'NOTE-10', 'feature/NOTE-10');
    write(root, { 'stacks/postgres/views/extra.sql': '-- extra\n' });
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', 'An extra view', '-m', 'Reneplane-Problem: NOTE-11');
    sh(root, 'switch', '-q', 'main');

    const report = await checkCodebank({ root, level: 'quick', gitFor });
    expect(result(report, 'needs:NOTE-8')).toMatchObject({ status: 'fail' });
    expect(result(report, 'needs:NOTE-8').detail).toMatch(/NOTE-8 → NOTE-9 → NOTE-8: these tickets contain each other's commits/);
    expect(result(report, 'needs:NOTE-10').detail).toMatch(/[0-9a-f]{7} "An extra view" names NOTE-11, which has no ticket branch/);
    expect(report.ok).toBe(false);
  });

  it('fails when a ticket reaches main, and when an ID has two branches', async () => {
    const root = library();
    sh(root, 'branch', 'bug/NOTE-1', 'feature/NOTE-1');
    sh(root, 'branch', 'feature/better-seed', 'main');
    sh(root, 'merge', '-q', '--no-edit', 'feature/NOTE-2');
    const report = await checkCodebank({ root, level: 'quick', gitFor });
    expect(result(report, 'branches')).toMatchObject({ status: 'fail' });
    expect(result(report, 'branches').detail).toMatch(/NOTE-1 has 2 branches \(bug\/NOTE-1, feature\/NOTE-1\)/);
    expect(result(report, 'branches').detail).toMatch(/feature\/better-seed isn't <type>\/<ID>/);
    expect(result(report, 'main-clean')).toMatchObject({ status: 'fail' });
    expect(result(report, 'main-clean').detail).toMatch(/"NOTE-2: visible tests" on main carries NOTE-2's trailer.*problems\/NOTE-2\/ is on main/);
  });

  it('keeps problem.yaml’s id, type and branch in step with the branch, and asks before writing', async () => {
    const root = base();
    sh(root, 'switch', '-q', '-c', 'hotfix/NOTE-7', 'main');
    // Reclassified: the branch says hotfix, the yaml still says bug, and it has no layers yet
    ticket(root, 'NOTE-7', 'hotfix/NOTE-7', { type: 'bug', extra: '' });

    const failed = await checkCodebank({ root, level: 'quick', gitFor });
    expect(result(failed, 'problem:NOTE-7')).toMatchObject({ status: 'fail' });
    expect(result(failed, 'problem:NOTE-7').detail).toMatch(/problem.yaml says type: bug, but the branch name \(hotfix\/NOTE-7\) says hotfix/);

    const asked: string[] = [];
    const confirm = async (question: string) => {
      asked.push(question);
      return true;
    };
    const fixed = await checkCodebank({ root, level: 'quick', gitFor, confirm });
    expect(asked[0]).toMatch(/^NOTE-7: write type: hotfix into problems\/NOTE-7\/problem.yaml\?$/);
    expect(asked[1]).toMatch(/^NOTE-7: write layers: \[database\]/);
    expect(result(fixed, 'problem:NOTE-7').status).toBe('pass');
    const yaml = readFileSync(join(root, 'problems/NOTE-7/problem.yaml'), 'utf8');
    expect(yaml).toMatch(/^# NOTE-7: keep this comment$/m);
    expect(yaml).toMatch(/^type: hotfix$/m);
    expect(yaml).toMatch(/difficulty: beginner\nlayers:\n {2}- database\n/);

    // Written, not committed: the branch is read as committed, and the check says so
    const uncommitted = await checkCodebank({ root, level: 'quick', gitFor });
    expect(result(uncommitted, 'branches').detail).toMatch(/uncommitted changes on hotfix\/NOTE-7 aren't checked/);
    expect(result(uncommitted, 'problem:NOTE-7').status).toBe('fail');
    sh(root, 'commit', '-q', '-am', 'NOTE-7 is a hotfix');
    expect(result(await checkCodebank({ root, level: 'quick', gitFor }), 'problem:NOTE-7').status).toBe('pass');
  });

  it('refuses tests after the fix, and a commit with both trailers', async () => {
    const root = base();
    sh(root, 'switch', '-q', '-c', 'feature/NOTE-1', 'main');
    write(root, { 'stacks/postgres/views/early.sql': '-- the fix first\n' });
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', 'Fix first', '-m', 'Reneplane-Problem: NOTE-1');
    ticket(root, 'NOTE-1', 'feature/NOTE-1', { fixed: false });
    write(root, { 'stacks/postgres/views/both.sql': '-- both\n' });
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', 'Everything at once', '-m', 'Reneplane-Tests: NOTE-1\nReneplane-Problem: NOTE-1');
    sh(root, 'switch', '-q', 'main');
    const detail = result(await checkCodebank({ root, level: 'quick', gitFor }), 'problem:NOTE-1').detail!;
    expect(detail).toMatch(/"NOTE-1: visible tests" \(tests\) comes after the fix [0-9a-f]{7} "Fix first"/);
    expect(detail).toMatch(/"Everything at once" carries both Reneplane-Tests and Reneplane-Problem/);
  });
});

/**
 * A python codebank (nothing booted): main has one migration and a seed with the same member twice;
 * bug/LIB-4's fix adds the migration that merges them. Ends on the ticket branch.
 */
function membersCodebank(): string {
  const root = mkdtempSync(join(tmpdir(), 'reneplane-seed-order-'));
  roots.push(root);
  write(root, {
    '.gitattributes': '* text=auto eol=lf\n',
    'codebank.yaml': 'format: 1\nid: library\nname: Library\nstacks:\n  python-postgres: { adapter: python, label: Python · FastAPI · PostgreSQL, engine: postgres, seed: db/seed.sql }\nseed: shared/seed/seed.json\n',
    'shared/seed/seed.json': JSON.stringify({ tables: [{ name: 'members', identity: true, columns: ['id', 'email'], rows: [[1, 'asha@example.com'], [2, 'Asha@Example.com']] }] }),
    'stacks/python-postgres/backend/alembic/versions/0001_create_members.py': 'revision = "0001"\ndown_revision = None\n',
    'stacks/python-postgres/backend/app/members.py': '# lookups\n',
  });
  sh(root, 'init', '-q', '-b', 'main');
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', 'The base product');
  sh(root, 'switch', '-q', '-c', 'bug/LIB-4', 'main');
  write(root, {
    'problems/LIB-4/problem.yaml':
      'id: LIB-4\nslug: lib-4-duplicate-members\nkind: app\ntype: bug\ntitle: The same member is registered twice\ndifficulty: intermediate\nlayers: [backend, database]\nbranch: bug/LIB-4\nstacks:\n  python-postgres:\n    allow: [backend/app/**, backend/alembic/versions/*.py, backend/tests/**]\nhidden: hidden/behaviours.mjs\n',
    'problems/LIB-4/brief.md': '# The same member is registered twice\n',
    'problems/LIB-4/hidden/behaviours.mjs': 'export const behaviours = [];\n',
    'stacks/python-postgres/backend/tests/test_members.py': 'def test_one_asha():\n    pass\n',
  });
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', 'LIB-4: visible tests', '-m', 'Reneplane-Tests: LIB-4');
  write(root, {
    'stacks/python-postgres/backend/alembic/versions/0002_unique_member_email.py': 'revision = "0002"\ndown_revision = "0001"\n',
    'stacks/python-postgres/backend/app/members.py': '# lookups, ignoring case\n',
  });
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', 'LIB-4: merge duplicate members', '-m', 'Reneplane-Problem: LIB-4');
  return root;
}

describe('where the seed goes', SLOW, () => {
  it('names the starter’s migrations in the seed of both the starter and the answer', async () => {
    const root = membersCodebank();
    const git = await gitFor(root);
    const work = scratch('reneplane-test-work-');
    roots.push(work);
    const { codebank, tickets } = await openCodebank(root, git, work);
    const problem = tickets.problems.find((candidate) => candidate.spec.id === 'LIB-4')!;
    const trees = await ticketTrees(git, tickets, codebank, problem, work);
    const starter = await project(git, trees.view, 'python-postgres', join(work, 'p-starter'), { problem, side: 'starter', source: trees.starter });
    const answer = await project(git, trees.view, 'python-postgres', join(work, 'p-answer'), { problem, side: 'reference', source: trees.answer, seedAfter: starter.migrations });
    expect(starter.migrations).toEqual(['0001_create_members.py']);
    const seedOf = (dir: string) => readFileSync(join(dir, 'db', 'seed.sql'), 'utf8');
    // The learner's migration (the fix's 0002) runs after the seed, on its rows
    expect(seedAfterOf(seedOf(answer.dir))).toEqual(['0001_create_members.py']);
    // The same file on both sides, so it never enters the reference patch
    expect(seedOf(answer.dir)).toBe(seedOf(starter.dir));
    expect(existsSync(join(answer.dir, 'backend/alembic/versions/0002_unique_member_email.py'))).toBe(true);
    // Left to itself, the answer would list its own 0002
    const alone = await project(git, trees.view, 'python-postgres', join(work, 'p-alone'), { problem, side: 'reference', source: trees.answer });
    expect(alone.migrations).toEqual(['0001_create_members.py', '0002_unique_member_email.py']);
  });

  it('codebank seed writes the same line for the checked-out branch', async () => {
    const root = membersCodebank();
    const git = await gitFor(root);
    const seedFile = join(root, 'stacks/python-postgres/db/seed.sql');
    const onTicket = await writeDevSeeds(loadCodebank(root), git);
    expect(onTicket.ticket).toBe('LIB-4');
    expect(onTicket.seeds).toEqual([{ stack: 'python-postgres', file: seedFile, after: ['0001_create_members.py'], learners: ['0002_unique_member_email.py'] }]);
    expect(seedAfterOf(readFileSync(seedFile, 'utf8'))).toEqual(['0001_create_members.py']);
    expect(readFileSync(seedFile, 'utf8')).toContain("(2, 'Asha@Example.com')");
    // On main every migration is the starting code's
    rmSync(seedFile);
    sh(root, 'switch', '-q', 'main');
    const onMain = await writeDevSeeds(loadCodebank(root), git);
    expect(onMain.ticket).toBeNull();
    expect(onMain.seeds[0]!.after).toEqual(['0001_create_members.py']);
    expect(onMain.seeds[0]!.learners).toEqual([]);
  });
});

describe('hidden tests in the full check', () => {
  /** A stand-in for reneplane-grader: grade/run.mjs writes what `--out` would, per side */
  function fakeGrader(starter: string, reference: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'reneplane-grader-'));
    roots.push(dir);
    const outcome = (status: string, passed: number) =>
      JSON.stringify({ status, failure: null, behaviours: [{ id: 'a', name: 'Counts each order once', status: passed > 0 ? 'passed' : 'failed', message: passed > 0 ? null : 'counted 2, expected 1' }, { id: 'b', name: 'Keeps empty months', status: passed > 1 ? 'passed' : 'failed', message: null }] });
    const sides: Record<string, string> = { failed: outcome('failed', 1), passed: outcome('passed', 2), refFails: outcome('failed', 0), none: '' };
    write(dir, {
      'grade/node_modules/.keep': '',
      'grade/run.mjs': `import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
const side = readFileSync(at('--patch'), 'utf8') ? ${JSON.stringify(sides[reference])} : ${JSON.stringify(sides[starter])};
if (!args.includes('--local') || !at('--bundle')) process.exit(2);
if (side) writeFileSync(at('--out'), side); else { console.error('docker: no such image'); process.exit(1); }
`,
    });
    return dir;
  }

  async function hidden(grader: string): Promise<{ status: string; detail?: string }> {
    const folder = mkdtempSync(join(tmpdir(), 'reneplane-hidden-'));
    roots.push(folder);
    write(folder, { 'grader.tar.gz': 'bundle', 'reference.patch': 'diff --git a/answer.sql b/answer.sql\n' });
    const results: { status: string; detail?: string }[] = [];
    await checkHidden({ id: 'hidden:NOTE-1:postgres', title: 'NOTE-1 on postgres: hidden tests' }, graderRunner(grader, true), { bundle: join(folder, 'grader.tar.gz'), reference: join(folder, 'reference.patch') }, (found) => {
      results.push(found);
      return found;
    });
    return results[0]!;
  }

  it('passes when the starter fails them and the reference passes them', async () => {
    expect(await hidden(fakeGrader('failed', 'passed'))).toMatchObject({ status: 'pass', detail: 'starter: 1 of 2 pass; reference: 2 of 2 pass' });
  });

  it('fails a reference that misses one, a starter that passes them all, and a runner with no result', async () => {
    expect(await hidden(fakeGrader('failed', 'refFails'))).toMatchObject({ status: 'fail', detail: "the reference doesn't pass the hidden tests (0 of 2 pass): Counts each order once (counted 2, expected 1); Keeps empty months" });
    expect(await hidden(fakeGrader('passed', 'passed'))).toMatchObject({ status: 'fail', detail: 'every hidden test passes on the starter (2 of 2 pass): they miss the problem' });
    expect(await hidden(fakeGrader('none', 'passed'))).toMatchObject({ status: 'fail', detail: "the grader's runner stopped without a result on the starter (exit 1)" });
  });

  it('is skipped, saying why, without a grader, its install or Docker', () => {
    expect(graderRunner(undefined, true)).toEqual({ skip: expect.stringMatching(/^no grader given: pass --grader/) });
    const bare = mkdtempSync(join(tmpdir(), 'reneplane-grader-'));
    roots.push(bare);
    expect(graderRunner(bare, true)).toEqual({ skip: expect.stringMatching(/isn't a reneplane-grader checkout/) });
    write(bare, { 'grade/run.mjs': '' });
    expect(graderRunner(bare, true)).toEqual({ skip: expect.stringMatching(/run npm ci --prefix grade/) });
    write(bare, { 'grade/node_modules/.keep': '' });
    expect(graderRunner(bare, false)).toEqual({ skip: 'the grader runs in Docker, and Docker is not running' });
    expect(graderRunner(bare, true)).toEqual({ runner: join(bare, 'grade', 'run.mjs') });
  });
});

describe('problem new', SLOW, () => {
  it('starts problems/<ID>/ from the ticket branch’s name, and nowhere else', async () => {
    const root = base();
    await expect(newProblem({ root, title: 'Lend the last copy once', difficulty: 'intermediate' }, null)).rejects.toThrow(/ticket branch named <type>\/<ID>.*this is main/);
    sh(root, 'switch', '-q', '-c', 'hotfix/NOTE-7', 'main');
    await expect(newProblem({ root, id: 'NOTE-8', title: 'Lend the last copy once', difficulty: 'intermediate' }, null)).rejects.toThrow(/the problem is NOTE-7, not NOTE-8/);
    await expect(newProblem({ root, title: 'Lend the last copy once', difficulty: 'medium' }, null)).rejects.toThrow(/"medium" is now "intermediate"/);

    const made = await newProblem({ root, title: 'Lend the last copy once', difficulty: 'intermediate' }, null);
    expect(made).toMatchObject({ id: 'NOTE-7', branch: 'hotfix/NOTE-7' });
    const spec = ProblemSpec.parse(parse(readFileSync(join(root, 'problems/NOTE-7/problem.yaml'), 'utf8')));
    expect(spec).toMatchObject({ id: 'NOTE-7', type: 'hotfix', branch: 'hotfix/NOTE-7', difficulty: 'intermediate', slug: 'note-7-lend-the-last-copy-once', hidden: 'hidden/behaviours.mjs' });
    expect(spec.stacks).toEqual({ postgres: { allow: ['answer.sql'] } });
    expect(readFileSync(join(root, 'problems/NOTE-7/brief.md'), 'utf8')).toMatch(/## Steps to reproduce[\s\S]*## Expected[\s\S]*## Actual[\s\S]*## Acceptance criteria/);
    expect(existsSync(join(root, 'problems/NOTE-7/hidden/behaviours.mjs'))).toBe(true);
    // It runs no git command: nothing is committed
    expect(sh(root, 'status', '--porcelain')).toMatch(/\?\? problems\//);
    await expect(newProblem({ root, title: 'Lend the last copy once', difficulty: 'intermediate' }, null)).rejects.toThrow(/problems\/NOTE-7\/ exists already/);
  });
});

describe('card details', SLOW, () => {
  it('refuses the old difficulty words, naming the new one', () => {
    const root = base();
    write(root, { 'problems/NOTE-1/problem.yaml': problemYaml('NOTE-1', 'bug/NOTE-1', 'bug').replace('difficulty: beginner', 'difficulty: medium') });
    expect(() => loadCodebank(root)).toThrow(/difficulty: "medium" is now "intermediate"/);
  });

  it('works out the layers a fix lands in from its learner paths', () => {
    const codebank = {
      root: '',
      problems: [],
      spec: { mounts: { frontend: 'shared/frontend' }, stacks: { 'node-postgres': { layers: { database: ['backend/src/repositories/**'] } } } },
    } as unknown as Parameters<typeof layersOf>[0];
    const app = { kind: 'app' } as Parameters<typeof layersOf>[1];
    expect(layersOf(codebank, app, { 'node-postgres': ['frontend/src/App.tsx', 'backend/src/routes/loans.ts', 'db/migrations/004_fines.sql'] })).toEqual(['frontend', 'backend', 'database']);
    expect(layersOf(codebank, app, { 'node-postgres': ['backend/src/repositories/loans.ts'] })).toEqual(['database']);
    expect(layersOf(codebank, { kind: 'sql' } as Parameters<typeof layersOf>[1], { postgres: ['answer.sql'] })).toEqual(['database']);
  });
});
