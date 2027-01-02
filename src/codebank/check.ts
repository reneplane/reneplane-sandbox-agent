import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMap, parseDocument, type Document } from 'yaml';
import { migrationAt, migrationIssues } from '../migrations.js';
import { Mission } from '../mission/mission.js';
import { BundleSource } from '../mission/source.js';
import { parseWorkspace } from '../mission/workspace.js';
import type { AgentEvent, RunResult } from '../protocol.js';
import { runFile } from '../util/process.js';
import { tarGz } from '../util/tar.js';
import { ADAPTERS, checkRules, hardcodedConfig } from './adapters.js';
import { buildTemplate, changedPaths, compileVariant, scratch, sha256File, walk, type CompileContext } from './compile.js';
import { buildStarterRepo, writeBundle } from './history.js';
import { layersOf, sameLayers } from './layers.js';
import { matchesAny, splitPatch } from './patch.js';
import { project, ProjectionError } from './project.js';
import { listFiles, unusualEntries, type TreeSource } from './repo.js';
import { parseSeed, seedSql } from './seed.js';
import { loadCodebank, loadCodebankSpec, loadStackGrade, SpecError, type CodebankSpec, type LoadedCodebank, type LoadedProblem } from './spec.js';
import { commitIssues, copiedFixes, dependencies, mainLeaks, materialize, parseTicketBranch, readTickets, ticketIds, ticketTrees, type Dependencies, type TicketSet } from './tickets.js';

/**
 * `reneplane-local codebank check`: is this repository fit to connect to the workspace? Three levels,
 * each only if the one before passed:
 *
 *   structure   files, schemas and the contract (seconds; every push); for tickets on their own
 *               branches also their names, trailers, problem.yaml, what they build on, and that
 *               none of their work is on main
 *   stacks      each stack's healthy product boots, migrates, seeds and passes its visible tests
 *   problems    each problem × stack: the starter boots and fails as expected; the reference passes;
 *               then the hidden tests, with the grader's own runner (starter fails, reference passes)
 *
 * Tickets are read from their branches as committed (tickets.ts). When one is checked out, `main` is
 * checked as committed too, so the base product is main and not the ticket.
 *
 * Booting uses the agent's own Mission engine, exactly what runs on a learner's computer. The hidden
 * tests run in reneplane-grader's runner (`grade/run.mjs --local`, Docker), the same run that verifies
 * a release; without a grader checkout or Docker they are skipped, and release verification still
 * runs them.
 */

export type Status = 'pass' | 'fail' | 'warn' | 'skip';

export interface CheckResult {
  id: string;
  title: string;
  status: Status;
  detail?: string;
  /** The last lines of output when something failed */
  log?: string[];
  durationMs?: number;
}

export interface CheckReport {
  codebank: string;
  commit: string;
  level: 'quick' | 'full';
  ok: boolean;
  summary: string;
  durationMs: number;
  results: CheckResult[];
}

export interface CheckOptions {
  root: string;
  level: 'quick' | 'full';
  stacks?: string[];
  problems?: string[];
  gitFor: CompileContext['gitFor'];
  onResult?: (result: CheckResult) => void;
  onProgress?: (line: string) => void;
  /** Keep the work folder (projections, repos, missions) for a look afterwards */
  keep?: boolean;
  /**
   * Asks before writing what the branch name or the fix says into a problem.yaml (id, type, branch,
   * layers). Without it (CI), a missing or different value fails.
   */
  confirm?: (question: string) => Promise<boolean>;
  /** A reneplane-grader checkout (`--grader`, RENEPLANE_GRADER): the full check runs the hidden tests with it */
  grader?: string;
}

const BOOT_BUDGET_MS = 3 * 60_000;
/** One grader run: install, build, migrate, start and judge, in containers (Java and .NET take longest) */
const HIDDEN_TIMEOUT_MS = 20 * 60_000;

export async function checkCodebank(options: CheckOptions): Promise<CheckReport> {
  const started = Date.now();
  const results: CheckResult[] = [];
  const add = (result: CheckResult) => {
    results.push(result);
    options.onResult?.(result);
    return result;
  };
  const git = await options.gitFor(options.root);
  const commit = (await git.run(['rev-parse', 'HEAD']).catch(() => 'uncommitted')).trim();

  const specTitle = 'codebank.yaml and problem.yaml files';
  const specError = (error: unknown) => (error instanceof SpecError ? error.message : (error as Error).message);
  let spec: CodebankSpec;
  try {
    spec = loadCodebankSpec(options.root);
  } catch (error) {
    add({ id: 'spec', title: specTitle, status: 'fail', detail: specError(error) });
    return finish(options, 'unknown', commit, results, started);
  }

  const work = scratch('reneplane-check-');
  const done = (id: string) => {
    if (!options.keep) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    else options.onProgress?.(`work folder kept: ${work}`);
    return finish(options, id, commit, results, started);
  };
  const tickets = await readTickets(git, spec);
  const ids = ticketIds(tickets);
  let codebank: LoadedCodebank;
  let base: TreeSource | undefined;
  try {
    // On a ticket branch the working tree is that ticket: the base product is main as committed
    const { current, main } = tickets.scan;
    if (current && parseTicketBranch(current) && main) {
      options.onProgress?.(`on ${current}: main and every ticket are checked as committed`);
      base = await materialize(git, (await git.run(['rev-parse', `${main}^{tree}`])).trim(), join(work, 'main-tree'));
    }
    codebank = loadCodebank(base?.root ?? options.root, { skip: (folder) => ids.has(folder) });
    const onBranches = tickets.scan.tickets.length ? `, ${tickets.scan.tickets.length} on ticket branches` : '';
    add({ id: 'spec', title: specTitle, status: 'pass', detail: `${Object.keys(codebank.spec.stacks).length} stacks, ${codebank.problems.length} problems on main${onBranches}` });
  } catch (error) {
    add({ id: 'spec', title: specTitle, status: 'fail', detail: specError(error) });
    return done('unknown');
  }

  const context: CompileContext = { codebank, git, gitFor: options.gitFor, work, onProgress: options.onProgress, base, tickets };
  const stacks = Object.keys(codebank.spec.stacks).filter((stack) => !options.stacks || options.stacks.includes(stack));
  const chosen = (problem: LoadedProblem) => !options.problems || options.problems.includes(problem.spec.id);
  const problems = codebank.problems.filter(chosen);

  await structure(context, options, stacks, problems, add);
  const needs = await ticketStructure(context, options, stacks, add);
  if (options.level === 'full' && results.every((result) => result.status !== 'fail')) {
    const docker = await hasDocker();
    const grader = graderRunner(options.grader, docker);
    for (const stack of stacks) await checkStack(context, stack, docker, add, options.onProgress);
    for (const problem of [...problems, ...tickets.problems.filter(chosen)]) {
      const testsOnly = needs.get(problem.spec.id)?.testsOnly ?? [];
      for (const stack of Object.keys(problem.spec.stacks).filter((name) => stacks.includes(name))) {
        await checkProblem(context, problem, stack, { docker, grader, testsOnly }, add, options.onProgress);
      }
    }
  }
  return done(codebank.spec.id);
}

function finish(options: CheckOptions, id: string, commit: string, results: CheckResult[], started: number): CheckReport {
  const failed = results.filter((result) => result.status === 'fail').length;
  const warned = results.filter((result) => result.status === 'warn').length;
  const passed = results.filter((result) => result.status === 'pass').length;
  const ok = failed === 0;
  const summary = ok
    ? `Reneplane-ready: ${passed} checks passed${warned ? `, ${warned} warnings` : ''}`
    : `Not ready: ${failed} failing, ${passed} passed${warned ? `, ${warned} warnings` : ''}`;
  return { codebank: id, commit, level: options.level, ok, summary, durationMs: Date.now() - started, results };
}

// ---- structure -------------------------------------------------------------------------------------

async function structure(context: CompileContext, options: CheckOptions, stacks: string[], problems: LoadedProblem[], add: (result: CheckResult) => CheckResult): Promise<void> {
  const { codebank, git } = context;
  const files = await listFiles(git);
  const paths = files.map((file) => file.path);

  // Paths every OS and every tool handles the same way
  const quoted = paths.filter((path) => !/^[\x20-\x7e]+$/.test(path) || /["\\]/.test(path));
  const lower = new Map<string, string>();
  const collisions: string[] = [];
  for (const path of paths) {
    const key = path.toLowerCase();
    if (lower.has(key)) collisions.push(`${lower.get(key)} / ${path}`);
    lower.set(key, path);
  }
  const unusual = await unusualEntries(git);
  const pathIssues = [
    ...quoted.map((path) => `${path}: use plain ASCII names`),
    ...collisions.map((pair) => `${pair} differ only by case (Windows and macOS can't hold both)`),
    ...unusual.map((path) => `${path}: symlinks and submodules aren't supported`),
  ];
  add({ id: 'paths', title: 'File names', status: pathIssues.length ? 'fail' : 'pass', detail: pathIssues.slice(0, 10).join('; ') || `${paths.length} files` });

  const attributes = existsSync(join(codebank.root, '.gitattributes')) ? readFileSync(join(codebank.root, '.gitattributes'), 'utf8') : '';
  // Files copied in on Windows keep CRLF until git checks them out again; projections read the working
  // tree, so they'd ship CRLF and patches made from the (LF) history wouldn't apply to them
  const crlf = (await git.run(['ls-files', '--eol']))
    .split('\n')
    .filter((line) => /^i\/lf\s+w\/crlf\s/.test(line) && !/eol=crlf/.test(line))
    .map((line) => line.split('\t').pop()!);
  const endingIssues = [
    ...(/^\*\s+text=auto(\s+eol=lf)?\s*$/m.test(attributes) ? [] : ['.gitattributes needs "* text=auto eol=lf" so Windows checkouts and diffs match everyone else']),
    ...(crlf.length ? [`${crlf.length} files have CRLF in the working tree but LF in git (${crlf.slice(0, 3).join(', ')}…); run: git rm -r -q --cached . && git reset -q --hard`] : []),
  ];
  add({ id: 'line-endings', title: 'Line endings', status: endingIssues.length ? 'fail' : 'pass', detail: endingIssues.join('; ') || undefined });

  add({
    id: 'workflow',
    title: 'CI workflow',
    status: existsSync(join(codebank.root, '.github', 'workflows', 'reneplane.yml')) ? 'pass' : 'warn',
    detail: existsSync(join(codebank.root, '.github', 'workflows', 'reneplane.yml')) ? undefined : '.github/workflows/reneplane.yml is missing: without it the platform never hears about this codebank',
  });

  if (codebank.spec.seed) {
    try {
      const seed = parseSeed(readFileSync(join(codebank.root, ...codebank.spec.seed.split('/')), 'utf8'), codebank.spec.seed);
      for (const engine of new Set(Object.values(codebank.spec.stacks).map((stack) => stack.engine))) seedSql(seed, engine);
      add({ id: 'seed', title: 'Seed data', status: 'pass', detail: `${seed.tables.length} tables` });
    } catch (error) {
      add({ id: 'seed', title: 'Seed data', status: 'fail', detail: (error as Error).message });
    }
  }

  for (const stack of stacks) {
    const spec = codebank.spec.stacks[stack]!;
    const id = `stack:${stack}`;
    try {
      const tree = await project(git, codebank, stack, join(context.work, 'structure', stack), { source: context.base });
      const treeFiles = walk(tree.dir);
      const issues = checkRules(spec.adapter, tree.dir, (pattern) => treeFiles.filter((path) => pattern.test(path)));
      const migrationSources = treeFiles.filter((path) => migrationAt(path) || /\/Migrations\/[^/]+\.Designer\.cs$/.test(path));
      issues.push(...migrationIssues(Object.fromEntries(migrationSources.map((path) => [path, readFileSync(join(tree.dir, path), 'utf8')]))));
      const workspaceFile = join(tree.dir, '.reneplane', 'workspace.yaml');
      if (!existsSync(workspaceFile)) issues.push('.reneplane/workspace.yaml is missing');
      else {
        try {
          const workspace = parseWorkspace(readFileSync(workspaceFile, 'utf8'));
          if (workspace.database.engine !== spec.engine) issues.push(`workspace.yaml says ${workspace.database.engine}, codebank.yaml says ${spec.engine}`);
          if (spec.adapter !== 'sql' && !workspace.services.backend) issues.push('workspace.yaml has no backend service');
          if (workspace.services.backend && !/\/health/.test(workspace.services.backend.ready)) issues.push('the backend service should be ready at a health endpoint (GET /api/health)');
        } catch (error) {
          issues.push(`.reneplane/workspace.yaml: ${(error as Error).message}`);
        }
      }
      for (const path of treeFiles.filter((file) => ADAPTERS[spec.adapter].sources.test(file) && !/(^|\/)(node_modules|target|bin|obj|\.venv)\//.test(file))) {
        const lines = readFileSync(join(tree.dir, path), 'utf8').split('\n');
        lines.forEach((line, index) => {
          const found = hardcodedConfig(line);
          if (found) issues.push(`${path}:${index + 1}: ${found}`);
        });
      }
      if (problems.some((problem) => problem.spec.kind === 'app' && problem.spec.stacks[stack])) {
        if (!loadStackGrade(codebank.root, stack)) issues.push(`stacks/${stack}/.reneplane/grade.yaml is missing (how the grader builds this stack)`);
      }
      add({ id, title: `Stack ${stack}: structure`, status: issues.length ? 'fail' : 'pass', detail: issues.slice(0, 12).join('; ') || spec.label });
    } catch (error) {
      add({ id, title: `Stack ${stack}: structure`, status: 'fail', detail: (error as Error).message });
    }
  }

  for (const problem of problems) {
    const base = join(codebank.root, ...problem.dir.split('/'));
    const issues: string[] = [];
    if (!existsSync(join(base, ...problem.spec.brief.split('/')))) issues.push(`brief ${problem.spec.brief} is missing`);
    if (!existsSync(join(base, ...problem.spec.hidden.split('/')))) issues.push(`hidden suite ${problem.spec.hidden} is missing`);
    const changes: Record<string, string[]> = {};
    for (const stack of Object.keys(problem.spec.stacks).filter((name) => stacks.includes(name))) {
      try {
        const where = join(context.work, 'structure', `${problem.spec.id}-${stack}`);
        const starter = await project(git, codebank, stack, join(where, 'starter'), { problem, side: 'starter', source: context.base });
        const reference = await project(git, codebank, stack, join(where, 'reference'), { problem, side: 'reference', source: context.base, seedAfter: starter.migrations });
        if (!walk(starter.dir).length) issues.push(`${stack}: the starter is empty`);
        changes[stack] = changedPaths(starter.dir, reference.dir);
      } catch (error) {
        issues.push(error instanceof ProjectionError ? error.message : `${stack}: ${(error as Error).message}`);
      }
    }
    // Written into the working tree only when it is main
    const file = context.base ? null : join(base, 'problem.yaml');
    if (!issues.length) issues.push(...(await settleLayers(context, options, problem, stacks, changes, file, 'switch to main and run the check there')));
    add({ id: `problem:${problem.spec.id}`, title: `Problem ${problem.spec.id}: structure`, status: issues.length ? 'fail' : 'pass', detail: issues.join('; ') || problem.spec.title });
  }
}

// ---- problem.yaml values the check works out ---------------------------------------------------------

/** Where a missing key goes: after the key that comes before it in docs/CODEBANK.md's example */
const AFTER: Record<string, string> = { id: '', type: 'kind', branch: 'brief', layers: 'difficulty' };

function setField(document: Document, key: string, value: unknown): void {
  const map = document.contents;
  if (!isMap(map) || map.has(key)) {
    document.set(key, value);
    return;
  }
  const after = AFTER[key];
  const index = after === '' ? 0 : map.items.findIndex((pair) => (pair.key as { value?: unknown } | null)?.value === after) + 1;
  if (after !== undefined && (after === '' || index > 0)) map.items.splice(index, 0, document.createPair(key, value));
  else document.set(key, value);
}

interface Change {
  field: string;
  yaml: unknown;
  want: unknown;
  /** Who says so: "the branch name (hotfix/LIB-7)", "the fix" */
  source: string;
}

const show = (value: unknown) => (Array.isArray(value) ? `[${value.join(', ')}]` : String(value));

/**
 * Asks to write `changes` into problem.yaml (comments kept); returns an issue for each change that
 * wasn't written. `file` is null when the file can't be written here (`elsewhere` says where it can).
 */
async function settle(options: CheckOptions, problemId: string, file: string | null, changes: Change[], elsewhere: string): Promise<string[]> {
  if (!changes.length) return [];
  const list = changes.map((change) => `${change.field}: ${show(change.want)}`).join(', ');
  let declined = false;
  if (file && existsSync(file) && options.confirm) {
    if (await options.confirm(`${problemId}: write ${list} into ${file.split(/[\\/]/).slice(-3).join('/')}?`)) {
      const document = parseDocument(readFileSync(file, 'utf8'));
      for (const change of changes) setField(document, change.field, change.want);
      writeFileSync(file, document.toString());
      options.onProgress?.(`wrote ${list} into ${problemId}'s problem.yaml: commit it as a plain commit, no trailer (git commit -m "${problemId}: problem.yaml" ${file.split(/[\\/]/).slice(-3).join('/')})`);
      return [];
    }
    declined = true;
  }
  const how = declined ? 'you said no' : !file ? elsewhere : 'run `reneplane-local codebank check` on your computer and accept the change';
  return changes.map(
    (change) => `${change.yaml === undefined ? `problem.yaml has no ${change.field}` : `problem.yaml says ${change.field}: ${show(change.yaml)}`}, but ${change.source} says ${show(change.want)} (${how})`,
  );
}

/** The fix's layers against problem.yaml's (only when every stack of the problem was looked at) */
async function settleLayers(context: CompileContext, options: CheckOptions, problem: LoadedProblem, stacks: string[], changes: Record<string, string[]>, file: string | null, elsewhere: string): Promise<string[]> {
  if (!Object.keys(problem.spec.stacks).every((stack) => stacks.includes(stack) && changes[stack])) return [];
  const trees = problem.ticket ? await ticketTrees(context.git, context.tickets!, context.codebank, problem, context.work) : null;
  const want = layersOf(trees?.view ?? context.codebank, problem.spec, changes);
  if (!want.length || sameLayers(problem.spec.layers, want)) return [];
  const issues = await settle(options, problem.spec.id, file, [{ field: 'layers', yaml: problem.spec.layers, want, source: 'the fix' }], elsewhere);
  if (!issues.length) problem.spec.layers = want;
  return issues;
}

// ---- tickets on their own branches -------------------------------------------------------------------

/** Checks the ticket branches; returns what each ticket builds on (for the full check) */
async function ticketStructure(context: CompileContext, options: CheckOptions, stacks: string[], add: (result: CheckResult) => CheckResult): Promise<Map<string, Dependencies>> {
  const set = context.tickets as TicketSet;
  const { scan } = set;
  if (!scan.tickets.length && !scan.duplicates.size && !scan.ignored.length) return new Map();
  const { git, codebank } = context;

  // The branches themselves
  const fails: string[] = [];
  const warns: string[] = [];
  if (!scan.main) fails.push('there is no main (or origin/main) to compare the tickets with');
  for (const [id, branches] of scan.duplicates) fails.push(`${id} has ${branches.length} branches (${branches.join(', ')}): a ticket has one; delete or rename the others`);
  for (const name of scan.ignored) warns.push(`${name} isn't <type>/<ID> (like feature/LIB-1): not a ticket, left out`);
  if (scan.current && parseTicketBranch(scan.current) && (await git.run(['status', '--porcelain'])).trim()) {
    warns.push(`uncommitted changes on ${scan.current} aren't checked: commit them first`);
  }
  add({
    id: 'branches',
    title: 'Ticket branches (<type>/<ID>)',
    status: fails.length ? 'fail' : warns.length ? 'warn' : 'pass',
    detail: [...fails, ...warns].join('; ') || scan.tickets.map((ticket) => ticket.branch).join(', '),
  });
  if (!scan.main) return new Map();

  const ids = ticketIds(set);
  const leaks = await mainLeaks(git, scan.main, ids);
  add({
    id: 'main-clean',
    title: 'No ticket work on main',
    status: leaks.length ? 'fail' : 'pass',
    detail: leaks.length ? `${leaks.slice(0, 6).join('; ')}: ticket branches are never merged into main; revert it there` : undefined,
  });

  const known = new Set([...ids, ...codebank.problems.map((problem) => problem.spec.id)]);
  const needs = await dependencies(git, set, known);
  for (const ticket of scan.tickets) {
    if (options.problems && !options.problems.includes(ticket.id)) continue;
    const info = set.infos.get(ticket.id)!;
    const loaded = set.loaded.get(ticket.id)!;
    const problem = loaded.problem;
    const issues = [...loaded.issues, ...commitIssues(info)];
    const warnings: string[] = [];
    // problem.yaml can be written only in the working tree of the branch itself
    const checkedOut = scan.current === ticket.branch && ticket.ref === `refs/heads/${ticket.branch}`;
    const file = checkedOut ? join(options.root, problem?.dir ?? `problems/${ticket.id}`, 'problem.yaml') : null;
    const elsewhere = `switch to ${ticket.branch} and run the check there`;
    if (problem) {
      issues.push(...(await settle(options, ticket.id, file, loaded.mismatches.map((mismatch) => ({ field: mismatch.field, yaml: mismatch.yaml, want: mismatch.branch, source: `the branch name (${ticket.branch})` })), elsewhere)));
      for (const [what, path] of [
        ['brief', problem.spec.brief],
        ['hidden suite', problem.spec.hidden],
      ] as const) {
        try {
          await git.run(['cat-file', '-e', `${ticket.sha}:${problem.dir}/${path}`]);
        } catch {
          issues.push(`${what} ${path} is missing`);
        }
      }
      if (info.fixes.length && !issues.length) {
        try {
          const trees = await ticketTrees(git, set, codebank, problem, context.work);
          const changes: Record<string, string[]> = {};
          for (const stack of Object.keys(problem.spec.stacks).filter((name) => stacks.includes(name))) {
            const where = join(context.work, 'structure', `${ticket.id}-${stack}`);
            const starter = await project(git, trees.view, stack, join(where, 'starter'), { problem, side: 'starter', source: trees.starter });
            const answer = await project(git, trees.view, stack, join(where, 'answer'), { problem, side: 'reference', source: trees.answer, seedAfter: starter.migrations });
            if (!walk(starter.dir).length) issues.push(`${stack}: the starter is empty`);
            changes[stack] = changedPaths(starter.dir, answer.dir);
            if (!changes[stack].length) issues.push(`${stack}: the fix changes nothing in this stack's learner tree`);
          }
          if (!issues.length) issues.push(...(await settleLayers(context, options, problem, stacks, changes, file, elsewhere)));
          warnings.push(...(await copiedFixes(git, set, ticket.id, trees.starter)));
        } catch (error) {
          issues.push((error as Error).message);
        }
      }
    }
    add({
      id: `problem:${ticket.id}`,
      title: `Problem ${ticket.id} (${ticket.branch}): structure`,
      status: issues.length ? 'fail' : 'pass',
      detail: issues.join('; ') || problem?.spec.title,
    });

    const found = needs.get(ticket.id)!;
    const name = (id: string) => (found.testsOnly.includes(id) ? `${id} (its tests only: ${ticket.id}'s answer must pass them)` : id);
    const indirect = found.needs.filter((id) => !found.direct.includes(id));
    const builds = found.direct.length ? `${found.direct.map(name).join(', ')}${indirect.length ? ` (and through them ${indirect.map(name).join(', ')})` : ''}` : 'nothing (branched from main)';
    warnings.unshift(...found.warnings);
    add({
      id: `needs:${ticket.id}`,
      title: `${ticket.id} builds on`,
      status: found.failures.length ? 'fail' : warnings.length ? 'warn' : 'pass',
      detail: [builds, ...found.failures, ...warnings].join('; '),
    });
  }
  return needs;
}

// ---- booting ---------------------------------------------------------------------------------------

async function hasDocker(): Promise<boolean> {
  const result = await runFile('docker', ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 20_000 }).catch(() => null);
  return result?.code === 0;
}

interface Booted {
  mission: Mission;
  logs: string[];
  bootMs: number;
}

/** Start a mission from a bundle file, the way a learner's agent would (minus the IDE) */
async function bootBundle(context: CompileContext, bundleFile: string, attemptId: string, variantId: string, onProgress?: (line: string) => void): Promise<Booted> {
  const logs: string[] = [];
  const root = join(context.work, 'missions');
  const emit = (event: AgentEvent, data: unknown) => {
    if (event === 'log') {
      const entry = data as { source: string; message: string };
      logs.push(`[${entry.source}] ${entry.message}`);
      if (logs.length > 200) logs.shift();
    } else if (event === 'boot.step') {
      const step = data as { id: string; status: string; detail?: string };
      if (step.status === 'active' && !step.detail) onProgress?.(`    ${step.id}`);
    } else if (event === 'run.line') {
      logs.push(`[tests] ${(data as { line: string }).line}`);
      if (logs.length > 200) logs.shift();
    }
  };
  const source = new BundleSource({ url: pathToFileURL(bundleFile).href, sha256: sha256File(bundleFile) }, { dir: join(root, attemptId, 'bundle'), dev: true, allowedHosts: [] });
  const mission = new Mission({ attemptId, missionId: 'check', variantId }, source, emit, { dev: true, root, watchFiles: false, mssql: 'docker' });
  const started = Date.now();
  try {
    await mission.plan();
    await mission.boot();
  } catch (error) {
    await mission.dispose().catch(() => undefined);
    throw Object.assign(error as Error, { logs });
  }
  return { mission, logs, bootMs: Date.now() - started };
}

function failedChecks(run: RunResult): string[] {
  return run.checks.filter((check) => check.status === 'failed' || check.status === 'error').map((check) => `${check.layer}: ${check.name}${check.message ? ` (${check.message.split('\n')[0]!.slice(0, 160)})` : ''}`);
}

async function checkStack(context: CompileContext, stack: string, docker: boolean, add: (result: CheckResult) => CheckResult, onProgress?: (line: string) => void): Promise<void> {
  const { codebank } = context;
  const spec = codebank.spec.stacks[stack]!;
  const id = `boot:${stack}`;
  const title = `Stack ${stack}: healthy product boots and passes its visible tests`;
  if (spec.engine === 'sqlserver' && !docker) {
    add({ id, title, status: 'skip', detail: 'SQL Server stacks are checked with Docker (SQL Server Express); Docker is not running' });
    return;
  }
  onProgress?.(`booting ${stack} (main)`);
  const started = Date.now();
  let booted: Booted | null = null;
  try {
    const tree = await project(context.git, codebank, stack, join(context.work, 'boot', stack, 'tree'), { source: context.base });
    const repo = await buildStarterRepo({ git: context.gitFor, dir: join(context.work, 'main', stack, 'repo'), branch: 'main', historyDir: null, starter: tree });
    const repoGit = await context.gitFor(repo.dir);
    const bundle = join(context.work, 'main', stack, 'repo.bundle');
    await writeBundle(repoGit, 'main', bundle);
    const workspaceText = readFileSync(join(tree.dir, '.reneplane', 'workspace.yaml'), 'utf8');
    const template = spec.engine === 'sqlserver' ? await buildTemplate(spec, tree.dir, parseWorkspace(workspaceText), join(context.work, 'main', stack), onProgress) : null;
    const manifest = { format: 1, codebank: codebank.spec.id, release: 'check', problem: '(main)', variant: stack, kind: spec.adapter === 'sql' ? 'sql' : 'app', branch: 'main', startCommit: repo.startCommit, requires: [], minAgentVersion: '0.0.0' };
    const file = join(context.work, 'main', stack, 'main.tar.gz');
    writeFileSync(
      file,
      tarGz([
        { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
        { path: 'repo.bundle', data: readFileSync(bundle) },
        { path: 'workspace.yaml', data: Buffer.from(workspaceText) },
        ...(template ? [{ path: 'template.sql', data: Buffer.from(template) }] : []),
      ]),
    );
    booted = await bootBundle(context, file, `chk-main-${stack}`, stack, onProgress);
    if (spec.adapter === 'sql') {
      // A SQL stack is its schema and data; the queries and their expected results come with each problem
      const tables = await booted.mission.schema();
      add({ id, title: `Stack ${stack}: the schema and data load`, status: tables.length ? 'pass' : 'fail', durationMs: Date.now() - started, detail: `${tables.length} tables, ${tables.reduce((sum, table) => sum + table.rowCount, 0)} rows` });
      return;
    }
    const run = await booted.mission.run();
    const failures = failedChecks(run);
    const status: Status = !run.build.ok || failures.length ? 'fail' : booted.bootMs > BOOT_BUDGET_MS ? 'warn' : 'pass';
    add({
      id,
      title,
      status,
      durationMs: Date.now() - started,
      detail: !run.build.ok
        ? 'the build failed'
        : failures.length
          ? `visible tests fail on the healthy product: ${failures.join('; ')}`
          : `${run.passed} visible tests pass; booted in ${Math.round(booted.bootMs / 1000)} s${booted.bootMs > BOOT_BUDGET_MS ? ' (over the 3-minute budget)' : ''}`,
      log: status === 'fail' ? (run.build.ok ? booted.logs.slice(-40) : run.build.log.slice(-40)) : undefined,
    });
  } catch (error) {
    add({ id, title, status: 'fail', durationMs: Date.now() - started, detail: (error as Error).message.split('\n')[0], log: ((error as { logs?: string[] }).logs ?? (error as Error).message.split('\n')).slice(-40) });
  } finally {
    await booted?.mission.dispose().catch(() => undefined);
  }
}

export interface ProblemRun {
  docker: boolean;
  /** The grader's runner, or why the hidden tests can't run here */
  grader: { runner: string } | { skip: string };
  /** Tickets whose tests this one carries without their fix: its reference must pass them */
  testsOnly: string[];
}

/** Where the grader's runner is (`<grader>/grade/run.mjs`), or why the hidden tests can't run here */
export function graderRunner(dir: string | undefined, docker: boolean): ProblemRun['grader'] {
  if (!dir) return { skip: 'no grader given: pass --grader <reneplane-grader folder> or set RENEPLANE_GRADER (release verification still runs them)' };
  const runner = join(dir, 'grade', 'run.mjs');
  if (!existsSync(runner)) return { skip: `${dir} isn't a reneplane-grader checkout (it has no grade/run.mjs)` };
  if (!existsSync(join(dir, 'grade', 'node_modules'))) return { skip: `the grader's runner isn't installed: run npm ci --prefix grade in ${dir}` };
  if (!docker) return { skip: 'the grader runs in Docker, and Docker is not running' };
  return { runner };
}

async function checkProblem(context: CompileContext, problem: LoadedProblem, stack: string, run: ProblemRun, add: (result: CheckResult) => CheckResult, onProgress?: (line: string) => void): Promise<void> {
  const { codebank } = context;
  const problemId = problem.spec.id;
  const spec = codebank.spec.stacks[stack]!;
  const id = `solve:${problemId}:${stack}`;
  const title = `${problemId} on ${stack}: the starter fails as expected and the reference passes`;
  const hidden = { id: `hidden:${problemId}:${stack}`, title: `${problemId} on ${stack}: hidden tests (the starter fails them, the reference passes them)` };
  if (spec.engine === 'sqlserver' && !run.docker) {
    const detail = 'SQL Server stacks are checked with Docker (SQL Server Express); Docker is not running';
    add({ id, title, status: 'skip', detail });
    add({ ...hidden, status: 'skip', detail });
    return;
  }
  onProgress?.(`booting ${problemId} on ${stack} (starter, then reference)`);
  const started = Date.now();
  let booted: Booted | null = null;
  // Set once the visible tests behave: the hidden tests run on the same bundle after the mission stops
  let graded: { bundle: string; reference: string } | null = null;
  try {
    const out = join(context.work, 'out');
    const { compiled, work } = await compileVariant(context, problem, stack, out, 'check');

    const allow = problem.spec.stacks[stack]!.allow;
    const outside = splitPatch(work.referencePatch)
      .flatMap((file) => file.paths)
      .filter((path) => !matchesAny(path, allow));
    if (outside.length) throw new Error(`the reference changes files learners may not change (add them to allow, or keep them out of the fix): ${outside.join(', ')}`);

    booted = await bootBundle(context, join(out, compiled.starter.file), `chk-${problemId}-${stack}`.replace(/[^A-Za-z0-9_-]/g, '-'), stack, onProgress);
    const starterRun = await booted.mission.run();
    if (!starterRun.build.ok) throw Object.assign(new Error('the starter does not build'), { logs: starterRun.build.log });
    const starterFailures = failedChecks(starterRun);
    const expected = problem.spec.stacks[stack]!.expectFailing;
    if (expected) {
      const notFailing = expected.filter((name) => !starterFailures.some((failure) => failure.includes(name)));
      if (notFailing.length) throw new Error(`these visible tests should fail on the starter but don't: ${notFailing.join('; ')}`);
    } else if (!starterFailures.length) {
      throw new Error('every visible test passes on the starter: the learner would have nothing to fix (or the tests miss the problem)');
    }

    onProgress?.('    applying the reference');
    await booted.mission.applyWork(work.referencePatch);
    const referenceRun = await booted.mission.run();
    const referenceFailures = failedChecks(referenceRun);
    if (!referenceRun.build.ok || referenceFailures.length) {
      // Another ticket's tests without its fix are allowed, but then this ticket's fix must pass them
      const branches = run.testsOnly.map((other) => context.tickets?.infos.get(other)?.ticket.branch ?? other);
      const carried = run.testsOnly.length
        ? ` (${problemId} carries ${run.testsOnly.join(', ')}'s tests without the fix: ${problemId}'s fix must make them pass, or merge ${branches.join(', ')} once that fix is committed)`
        : '';
      throw Object.assign(new Error(`the reference doesn't pass the visible tests: ${referenceRun.build.ok ? referenceFailures.join('; ') : 'the build failed'}${carried}`), {
        logs: referenceRun.build.ok ? booted.logs : referenceRun.build.log,
      });
    }
    const slow = booted.bootMs > BOOT_BUDGET_MS;
    add({
      id,
      title,
      status: slow ? 'warn' : 'pass',
      durationMs: Date.now() - started,
      detail: `starter: ${starterFailures.length} failing as expected; reference: ${referenceRun.passed} passing; changes ${compiled.referenceChanges.length} files; booted in ${Math.round(booted.bootMs / 1000)} s${slow ? ' (over the 3-minute budget)' : ''}`,
    });
    graded = { bundle: join(out, compiled.grader.file), reference: join(out, compiled.reference.file) };
  } catch (error) {
    add({ id, title, status: 'fail', durationMs: Date.now() - started, detail: (error as Error).message.split('\n')[0], log: ((error as { logs?: string[] }).logs ?? booted?.logs ?? (error as Error).message.split('\n')).slice(-40) });
  } finally {
    await booted?.mission.dispose().catch(() => undefined);
  }
  if (!graded) add({ ...hidden, status: 'skip', detail: 'not run: the visible tests step failed' });
  else await checkHidden(hidden, run.grader, graded, add, onProgress);
}

/** What `grade/run.mjs --out` writes (reneplane-grader) */
interface GraderResult {
  status: 'passed' | 'failed' | 'error';
  failure?: { stage: string; message: string; log?: string[] } | null;
  behaviours: { id: string; name: string; status: 'passed' | 'failed'; message?: string | null }[];
  internalError?: string;
}

/**
 * The hidden tests through the grader's own runner, exactly as a release is verified: the starter (no
 * changes) must fail them and the reference must pass them.
 */
export async function checkHidden(
  result: { id: string; title: string },
  grader: ProblemRun['grader'],
  graded: { bundle: string; reference: string },
  add: (result: CheckResult) => CheckResult,
  onProgress?: (line: string) => void,
): Promise<void> {
  if ('skip' in grader) {
    add({ ...result, status: 'skip', detail: grader.skip });
    return;
  }
  const started = Date.now();
  const folder = dirname(graded.bundle);
  const grade = async (side: 'starter' | 'reference'): Promise<GraderResult> => {
    onProgress?.(`    hidden tests on the ${side} (the grader, in Docker)`);
    let patch = graded.reference;
    if (side === 'starter') {
      patch = join(folder, 'empty.patch');
      writeFileSync(patch, '');
    }
    const out = join(folder, `hidden-${side}.json`);
    rmSync(out, { force: true });
    const ran = await runFile(process.execPath, [grader.runner, '--local', '--bundle', graded.bundle, '--patch', patch, '--out', out], {
      cwd: dirname(dirname(grader.runner)),
      timeoutMs: HIDDEN_TIMEOUT_MS,
    });
    if (!existsSync(out)) {
      throw Object.assign(new Error(`the grader's runner stopped without a result on the ${side} (exit ${ran.code})`), { logs: `${ran.stdout}\n${ran.stderr}`.trim().split('\n') });
    }
    return JSON.parse(readFileSync(out, 'utf8')) as GraderResult;
  };
  const passing = (outcome: GraderResult) => `${outcome.behaviours.filter((behaviour) => behaviour.status === 'passed').length} of ${outcome.behaviours.length} pass`;
  const why = (outcome: GraderResult) =>
    outcome.failure
      ? `${outcome.failure.stage}: ${outcome.failure.message}`
      : outcome.behaviours
          .filter((behaviour) => behaviour.status !== 'passed')
          .slice(0, 5)
          .map((behaviour) => `${behaviour.name}${behaviour.message ? ` (${behaviour.message})` : ''}`)
          .join('; ');
  try {
    const starter = await grade('starter');
    const reference = await grade('reference');
    const fail = (detail: string, outcome: GraderResult) => add({ ...result, status: 'fail', durationMs: Date.now() - started, detail, log: outcome.failure?.log?.slice(-40) });
    if (starter.status === 'error') return void fail(`the grader couldn't finish on the starter: ${starter.internalError ?? starter.failure?.message ?? 'no reason given'}`, starter);
    if (reference.status === 'error') return void fail(`the grader couldn't finish on the reference: ${reference.internalError ?? reference.failure?.message ?? 'no reason given'}`, reference);
    if (reference.status !== 'passed') return void fail(`the reference doesn't pass the hidden tests (${passing(reference)}): ${why(reference)}`, reference);
    if (starter.status !== 'failed') return void fail(`every hidden test passes on the starter (${passing(starter)}): they miss the problem`, starter);
    add({ ...result, status: 'pass', durationMs: Date.now() - started, detail: `starter: ${passing(starter)}; reference: ${passing(reference)}` });
  } catch (error) {
    add({ ...result, status: 'fail', durationMs: Date.now() - started, detail: (error as Error).message.split('\n')[0], log: ((error as { logs?: string[] }).logs ?? []).slice(-40) });
  }
}
