import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import type { Git } from '../mission/git.js';
import { splitPatch } from './patch.js';
import { applyIn } from './project.js';
import { commitDiff, walk, type TreeSource } from './repo.js';
import { checkProblem, loadCodebank, loadCodebankSpec, parseProblem, PROBLEM_ID, ProblemSpec, SpecError, type CodebankSpec, type LoadedCodebank, type LoadedProblem, type TicketRef, type TicketType } from './spec.js';

/**
 * Tickets on their own branches. A ticket is a branch named <type>/<ID> (feature/LIB-1, bug/LIB-2,
 * hotfix/LIB-7) that is never merged into main. Its commits are marked by trailers:
 *
 *   Reneplane-Tests: <ID>     its visible tests and problems/<ID>/, before the first fix
 *   Reneplane-Problem: <ID>   its fix, one or more commits
 *   no trailer                anything else (a bug or hotfix first puts its bug in, unmarked)
 *
 * The answer is main merged with the branch (git merge-tree), so later fixes on main reach every
 * ticket. The starter is the answer with the ticket's own fix commits taken back, newest first.
 *
 * A ticket built on another (branched from it, or with it merged in) carries that ticket's trailers
 * in `git log main..<branch>`: that is how its dependencies are found. Nobody writes them down.
 */

export class TicketError extends Error {}

const PREFIXES = ['feature', 'bug', 'hotfix'];

/** feature/LIB-1 → { type: feature, id: LIB-1 }; null for any other name */
export function parseTicketBranch(name: string): { type: TicketType; id: string } | null {
  const match = /^(feature|bug|hotfix)\/(.+)$/.exec(name);
  if (!match || !PROBLEM_ID.test(match[2]!)) return null;
  return { type: match[1] as TicketType, id: match[2]! };
}

export interface BranchScan {
  /** What tickets are compared with: refs/heads/main, else refs/remotes/origin/main (CI); null without either */
  main: string | null;
  tickets: TicketRef[];
  /** Branches under feature/, bug/ or hotfix/ whose names aren't <type>/<ID>: not tickets */
  ignored: string[];
  /** IDs with more than one branch (feature/LIB-1 and bug/LIB-1): none of them is used */
  duplicates: Map<string, string[]>;
  /** The checked-out branch; null on a detached HEAD */
  current: string | null;
}

export async function currentBranch(git: Git): Promise<string | null> {
  try {
    return (await git.run(['symbolic-ref', '--short', '-q', 'HEAD'])).trim() || null;
  } catch {
    return null;
  }
}

async function firstRef(git: Git, candidates: string[]): Promise<string | null> {
  for (const ref of candidates) {
    try {
      await git.run(['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
      return ref;
    } catch {
      // not this one
    }
  }
  return null;
}

/** Ticket branches, local first; origin's copy counts when there's no local branch of that name (CI) */
export async function scanBranches(git: Git): Promise<BranchScan> {
  const patterns = PREFIXES.flatMap((prefix) => [`refs/heads/${prefix}`, `refs/remotes/origin/${prefix}`]);
  const out = await git.run(['for-each-ref', '--format=%(refname)%09%(objectname)', ...patterns]);
  const local = new Map<string, { ref: string; sha: string }>();
  const remote = new Map<string, { ref: string; sha: string }>();
  for (const line of out.split('\n').filter(Boolean)) {
    const [ref = '', sha = ''] = line.split('\t');
    if (ref.startsWith('refs/heads/')) local.set(ref.slice('refs/heads/'.length), { ref, sha });
    else remote.set(ref.slice('refs/remotes/origin/'.length), { ref, sha });
  }
  const ignored: string[] = [];
  const byId = new Map<string, TicketRef[]>();
  for (const name of [...new Set([...local.keys(), ...remote.keys()])].sort()) {
    const parsed = parseTicketBranch(name);
    if (!parsed) {
      ignored.push(name);
      continue;
    }
    const { ref, sha } = local.get(name) ?? remote.get(name)!;
    byId.set(parsed.id, [...(byId.get(parsed.id) ?? []), { branch: name, type: parsed.type, id: parsed.id, ref, sha }]);
  }
  const tickets: TicketRef[] = [];
  const duplicates = new Map<string, string[]>();
  for (const [id, refs] of byId) {
    if (refs.length > 1) duplicates.set(id, refs.map((ticket) => ticket.branch));
    else tickets.push(refs[0]!);
  }
  return {
    main: await firstRef(git, ['refs/heads/main', 'refs/remotes/origin/main']),
    tickets: tickets.sort((a, b) => (a.id < b.id ? -1 : 1)),
    ignored,
    duplicates,
    current: await currentBranch(git),
  };
}

// ---- commits and trailers --------------------------------------------------------------------------

export interface TicketCommit {
  sha: string;
  /** More than one: a merge */
  parents: string[];
  subject: string;
  /** IDs in its Reneplane-Tests trailers */
  tests: string[];
  /** IDs in its Reneplane-Problem trailers */
  fixes: string[];
}

/** Same style as problemCommits (repo.ts): one record per commit, the trailers' values comma-separated */
const TRAILER_FORMAT = '%H%x1f%P%x1f%s%x1f%(trailers:key=Reneplane-Tests,valueonly,separator=%x2C)%x1f%(trailers:key=Reneplane-Problem,valueonly,separator=%x2C)';

/** Commits in `range` (git log arguments), newest first */
export async function trailerCommits(git: Git, range: string[]): Promise<TicketCommit[]> {
  const out = await git.run(['log', '-z', '--topo-order', `--format=${TRAILER_FORMAT}`, ...range]);
  const ids = (value = '') =>
    value
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
  return out
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const [sha = '', parents = '', subject = '', tests, fixes] = record.replace(/^\n/, '').split('\x1f');
      return { sha, parents: parents.split(' ').filter(Boolean), subject, tests: ids(tests), fixes: ids(fixes) };
    });
}

export const describeCommit = (commit: TicketCommit) => `${commit.sha.slice(0, 7)} "${commit.subject}"`;

export interface TicketInfo {
  ticket: TicketRef;
  /** main..<branch>, newest first */
  commits: TicketCommit[];
  /** Its own Reneplane-Tests commits */
  tests: TicketCommit[];
  /** Its own Reneplane-Problem commits */
  fixes: TicketCommit[];
  /** Other tickets whose trailers are on this branch: what it builds on */
  others: Map<string, { tests: TicketCommit[]; fixes: TicketCommit[] }>;
}

export async function readTicket(git: Git, main: string, ticket: TicketRef): Promise<TicketInfo> {
  const commits = await trailerCommits(git, [`${main}..${ticket.ref}`]);
  const others = new Map<string, { tests: TicketCommit[]; fixes: TicketCommit[] }>();
  for (const commit of commits) {
    for (const [kind, ids] of [
      ['tests', commit.tests],
      ['fixes', commit.fixes],
    ] as const) {
      for (const id of ids.filter((value) => value !== ticket.id)) {
        const entry = others.get(id) ?? { tests: [], fixes: [] };
        entry[kind].push(commit);
        others.set(id, entry);
      }
    }
  }
  return {
    ticket,
    commits,
    tests: commits.filter((commit) => commit.tests.includes(ticket.id)),
    fixes: commits.filter((commit) => commit.fixes.includes(ticket.id)),
    others,
  };
}

/** How the branch's own commits break the rules; empty when they don't */
export function commitIssues(info: TicketInfo): string[] {
  const { id } = info.ticket;
  const issues: string[] = [];
  if (!info.tests.length) issues.push(`no commit has "Reneplane-Tests: ${id}": commit its visible tests and problems/${id}/ with --trailer "Reneplane-Tests: ${id}"`);
  if (!info.fixes.length) issues.push(`no commit has "Reneplane-Problem: ${id}": commit the fix with --trailer "Reneplane-Problem: ${id}"`);
  for (const commit of info.commits) {
    const own = commit.tests.includes(id) || commit.fixes.includes(id);
    if (!own) continue;
    if (commit.tests.length && commit.fixes.length) issues.push(`${describeCommit(commit)} carries both Reneplane-Tests and Reneplane-Problem: the tests and the fix go in separate commits`);
    if (commit.parents.length > 1) issues.push(`${describeCommit(commit)} is a merge commit with a trailer: merge commits carry none`);
  }
  // Tests first: every tests commit is older than every fix commit (the list is newest first)
  const oldestFix = Math.max(...info.fixes.map((fix) => info.commits.indexOf(fix)));
  for (const tests of info.tests) {
    if (info.fixes.length && info.commits.indexOf(tests) < oldestFix) {
      issues.push(`${describeCommit(tests)} (tests) comes after the fix ${describeCommit(info.commits[oldestFix]!)}: commit the tests before the fix`);
    }
  }
  return issues;
}

// ---- the answer and the starter --------------------------------------------------------------------

/** main merged with the branch, as a tree id (nothing is checked out, no ref moves) */
export async function answerTree(git: Git, main: string, ticket: TicketRef): Promise<string> {
  try {
    return (await git.run(['merge-tree', '--write-tree', '--name-only', '--no-messages', main, ticket.ref])).split('\n')[0]!.trim();
  } catch (error) {
    // Conflicts: git prints the tree, then the conflicted files, and exits with 1
    const lines = (error as Error).message
      .replace(/^git merge-tree failed: /, '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length && /^[0-9a-f]{40,64}$/.test(lines[0]!)) {
      throw new TicketError(`${ticket.branch} doesn't merge cleanly with main (conflicts in ${lines.slice(1).join(', ') || 'some files'}): merge main into ${ticket.branch} and resolve them`);
    }
    throw error;
  }
}

/** A tree's files written to `dir` through a throwaway index (the author's index and working tree are untouched) */
export async function materialize(git: Git, tree: string, dir: string): Promise<TreeSource> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const scratch = mkdtempSync(join(tmpdir(), 'reneplane-index-'));
  const env = { GIT_INDEX_FILE: join(scratch, 'index') };
  try {
    await git.run(['read-tree', tree], { env });
    await git.run(['-c', 'core.autocrlf=false', 'checkout-index', '--all', '--force', `--prefix=${dir.split(sep).join('/')}/`], { env });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const files = (await git.run(['ls-tree', '-r', '-z', tree]))
    .split('\0')
    .filter(Boolean)
    .flatMap((entry) => {
      const [info = '', path = ''] = entry.split('\t');
      const mode = info.split(' ')[0];
      return mode === '100644' || mode === '100755' ? [{ path, executable: mode === '100755' }] : [];
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  return { root: dir, files };
}

/** The starter: the answer with the ticket's own fix commits taken back, newest first */
export async function revertFixes(git: Git, answer: TreeSource, info: TicketInfo, dir: string, seed?: string): Promise<TreeSource> {
  const { branch, id } = info.ticket;
  rmSync(dir, { recursive: true, force: true });
  cpSync(answer.root, dir, { recursive: true });
  for (const commit of info.fixes) {
    if (commit.parents.length > 1) throw new TicketError(`${describeCommit(commit)} is a merge commit carrying "Reneplane-Problem: ${id}": put the fix in ordinary commits`);
    const diff = await commitDiff(git, commit.sha);
    if (seed && splitPatch(diff).some((file) => file.paths.includes(seed))) {
      throw new TicketError(`the fix ${describeCommit(commit)} changes ${seed}; a fix can't change the seed yet (change it on main, or in the tests commit)`);
    }
    try {
      await applyIn(git, dir, diff, true, '');
    } catch {
      throw new TicketError(`the fix ${describeCommit(commit)} doesn't come back out of main + ${branch}: a later commit, or main, changes the same lines. Merge main into ${branch} and keep the fix's lines in the fix commits`);
    }
  }
  const executables = new Set(answer.files.filter((file) => file.executable).map((file) => file.path));
  return { root: dir, files: walk(dir).map((path) => ({ path, executable: executables.has(path) })) };
}

// ---- the problem on the branch ---------------------------------------------------------------------

/** id, type and branch may be missing: the branch's name says what they are */
const TicketProblemSpec = ProblemSpec.partial({ id: true, type: true, branch: true });

export type BranchField = 'id' | 'type' | 'branch';

export interface TicketProblem {
  /** The problem, with id, type and branch as the branch name says */
  problem?: LoadedProblem;
  /** Fields the yaml leaves out (yaml undefined) or says differently */
  mismatches: { field: BranchField; yaml: string | undefined; branch: string }[];
  /** Why it couldn't be loaded */
  issues: string[];
}

export async function loadTicketProblem(git: Git, spec: CodebankSpec, ticket: TicketRef): Promise<TicketProblem> {
  const dir = `problems/${ticket.id}`;
  const file = `${dir}/problem.yaml`;
  let text: string;
  try {
    text = await git.run(['show', `${ticket.sha}:${file}`]);
  } catch {
    return { mismatches: [], issues: [`${ticket.branch} has no ${file}: on the branch, run reneplane-local problem new and commit it with --trailer "Reneplane-Tests: ${ticket.id}"`] };
  }
  try {
    const parsed = parseProblem(TicketProblemSpec, text, file);
    const expected: Record<BranchField, string> = { id: ticket.id, type: ticket.type, branch: ticket.branch };
    const mismatches = (['id', 'type', 'branch'] as const).filter((field) => parsed[field] !== expected[field]).map((field) => ({ field, yaml: parsed[field], branch: expected[field] }));
    const full = { ...parsed, ...expected } as ProblemSpec;
    checkProblem(full, file, ticket.id, spec);
    return { problem: { spec: full, dir, ticket }, mismatches, issues: [] };
  } catch (error) {
    return { mismatches: [], issues: [error instanceof SpecError ? error.message : (error as Error).message] };
  }
}

// ---- every ticket ----------------------------------------------------------------------------------

export interface TicketTrees {
  answer: TreeSource;
  starter: TreeSource;
  /** The codebank as this ticket sees it: files from its answer, codebank.yaml from main */
  view: LoadedCodebank;
}

export interface TicketSet {
  scan: BranchScan;
  /** Tickets whose problem.yaml loads */
  problems: LoadedProblem[];
  loaded: Map<string, TicketProblem>;
  infos: Map<string, TicketInfo>;
  trees: Map<string, Promise<TicketTrees>>;
}

/** Every ticket branch, its commits and its problem.yaml (an empty set outside a git repository) */
export async function readTickets(git: Git, spec: CodebankSpec): Promise<TicketSet> {
  let scan: BranchScan;
  try {
    scan = await scanBranches(git);
  } catch {
    scan = { main: null, tickets: [], ignored: [], duplicates: new Map(), current: null };
  }
  const set: TicketSet = { scan, problems: [], loaded: new Map(), infos: new Map(), trees: new Map() };
  if (!scan.main) return set;
  for (const ticket of scan.tickets) {
    set.infos.set(ticket.id, await readTicket(git, scan.main, ticket));
    const loaded = await loadTicketProblem(git, spec, ticket);
    set.loaded.set(ticket.id, loaded);
    if (loaded.problem) set.problems.push(loaded.problem);
  }
  return set;
}

/** IDs that belong to a ticket branch: their problems/<ID>/ folders are read from the branch */
export function ticketIds(set: TicketSet): Set<string> {
  return new Set([...set.scan.tickets.map((ticket) => ticket.id), ...set.scan.duplicates.keys()]);
}

/** A ticket's answer and starter trees, made once per run under `work` */
export function ticketTrees(git: Git, set: TicketSet, codebank: LoadedCodebank, problem: LoadedProblem, work: string): Promise<TicketTrees> {
  const id = problem.spec.id;
  let trees = set.trees.get(id);
  if (!trees) {
    trees = (async () => {
      const info = set.infos.get(id);
      if (!info || !set.scan.main || !problem.ticket) throw new TicketError(`${id} isn't a ticket on a branch`);
      const tree = await answerTree(git, set.scan.main, problem.ticket);
      const answer = await materialize(git, tree, join(work, 'tickets', id, 'answer'));
      const starter = await revertFixes(git, answer, info, join(work, 'tickets', id, 'starter'), codebank.spec.seed);
      return { answer, starter, view: { root: answer.root, spec: codebank.spec, problems: [problem] } };
    })();
    set.trees.set(id, trees);
  }
  return trees;
}

// ---- dependencies ----------------------------------------------------------------------------------

export interface Dependencies {
  /** Every ticket whose commits this one contains (stored in the release) */
  needs: string[];
  /** The ones no other needed ticket brings already (the Missions card shows these) */
  direct: string[];
  /**
   * Needed tickets whose tests are here but none of their fix: allowed (this ticket may need their
   * tests), so its own fix must make them pass; the full check runs them on the reference
   */
  testsOnly: string[];
  failures: string[];
  warnings: string[];
}

/** Content fingerprints (git patch-id) of the commits `git log` lists for `args`: sha → patch id */
async function patchIds(git: Git, args: string[]): Promise<Map<string, string>> {
  const log = await git.run(['log', '-p', '--no-merges', '--no-color', '--no-ext-diff', '--pretty=medium', ...args], { timeoutMs: 300_000 });
  const ids = new Map<string, string>();
  if (!log.trim()) return ids;
  for (const line of (await git.run(['patch-id', '--stable'], { input: log })).split('\n').filter(Boolean)) {
    const [patchId = '', sha = ''] = line.split(' ');
    ids.set(sha, patchId);
  }
  return ids;
}

/** A path of `needs` edges from `from` back to itself, or null */
function cycleThrough(from: string, needs: Map<string, string[]>): string[] | null {
  const parent = new Map<string, string>();
  const queue = [...(needs.get(from) ?? [])];
  for (const next of queue) parent.set(next, from);
  while (queue.length) {
    const id = queue.shift()!;
    if (id === from) {
      const path = [from];
      for (let at = parent.get(from)!; at !== from; at = parent.get(at)!) path.unshift(at);
      return [from, ...path];
    }
    for (const next of needs.get(id) ?? []) {
      if (!parent.has(next)) {
        parent.set(next, id);
        queue.push(next);
      }
    }
  }
  return null;
}

/**
 * What each ticket builds on: every other ID in a trailer on its branch (one commit is enough).
 * `known`: IDs that exist (ticket branches and problems on main); any other ID is a typo.
 */
export async function dependencies(git: Git, set: TicketSet, known: Set<string>): Promise<Map<string, Dependencies>> {
  const needs = new Map([...set.infos].map(([id, info]) => [id, [...info.others.keys()].sort()]));
  const result = new Map<string, Dependencies>();
  for (const [id, info] of set.infos) {
    const failures: string[] = [];
    const warnings: string[] = [];
    const testsOnly: string[] = [];
    let mine: Map<string, string> | null = null;
    for (const other of needs.get(id)!) {
      const found = info.others.get(other)!;
      if (!known.has(other)) {
        failures.push(`${describeCommit(found.tests[0] ?? found.fixes[0]!)} names ${other}, which has no ticket branch (<type>/${other}) or problems/${other}/ on main: fix the trailer`);
        continue;
      }
      // Their tests without their fix is allowed: this ticket's own fix must make them pass
      const onlyTests = found.tests.length > 0 && !found.fixes.length;
      if (onlyTests) testsOnly.push(other);
      const theirs = set.infos.get(other);
      if (!theirs) continue;
      const branch = theirs.ticket.branch;
      // An older copy: commits of theirs this branch lacks, even as rebased copies (same patch id).
      // With their tests only, their fix is left out on purpose: only newer tests count.
      const have = new Set(info.commits.map((commit) => commit.sha));
      const missing = [...theirs.tests, ...(onlyTests ? [] : theirs.fixes)].filter((commit) => !have.has(commit.sha) && commit.parents.length <= 1);
      if (!missing.length) continue;
      mine ??= await patchIds(git, [`${set.scan.main}..${info.ticket.ref}`]);
      const present = new Set(mine.values());
      const fingerprints = await patchIds(git, ['--no-walk', ...missing.map((commit) => commit.sha)]);
      const lacking = missing.filter((commit) => !present.has(fingerprints.get(commit.sha) ?? ''));
      if (lacking.length) {
        warnings.push(`${id} has an older ${other} (missing ${lacking.map(describeCommit).join(', ')}): merge ${branch} again if ${id} should have the latest`);
      }
    }
    const cycle = cycleThrough(id, needs);
    if (cycle) failures.push(`${cycle.join(' → ')}: these tickets contain each other's commits; a ticket builds on finished tickets, never both ways (undo the merge that closed the loop)`);
    const all = needs.get(id)!;
    const direct = all.filter((candidate) => !all.some((other) => other !== candidate && (needs.get(other) ?? []).includes(candidate)));
    result.set(id, { needs: all, direct, testsOnly, failures, warnings });
  }
  return result;
}

/** Another ticket's fix inside this one's starter without its commits (a squash merge, a copy) */
export async function copiedFixes(git: Git, set: TicketSet, id: string, starter: TreeSource): Promise<string[]> {
  const info = set.infos.get(id)!;
  const warnings: string[] = [];
  for (const [other, theirs] of set.infos) {
    if (other === id || info.others.has(other) || !theirs.fixes.length) continue;
    let contained = true;
    for (const commit of theirs.fixes) {
      if (commit.parents.length > 1) {
        contained = false;
        break;
      }
      const diff = await commitDiff(git, commit.sha);
      try {
        // Their fix is here when it comes back out cleanly
        await git.run(['apply', '--check', '-R', '--binary', '--whitespace=nowarn', '-'], { cwd: starter.root, input: diff, env: { GIT_CEILING_DIRECTORIES: dirname(starter.root) } });
      } catch {
        contained = false;
        break;
      }
    }
    if (contained) warnings.push(`${id} seems to contain ${other}'s fix without its commits (a squash merge or a copy): merge ${theirs.ticket.branch} normally, so ${id} builds on ${other}`);
  }
  return warnings;
}

/** Ticket work that reached main: trailer commits or problems/<ID>/ of a ticket that has a branch */
export async function mainLeaks(git: Git, main: string, ids: Set<string>): Promise<string[]> {
  const leaks: string[] = [];
  for (const commit of await trailerCommits(git, [main])) {
    const named = [...new Set([...commit.tests, ...commit.fixes])].filter((id) => ids.has(id));
    if (named.length) leaks.push(`${describeCommit(commit)} on main carries ${named.join(', ')}'s trailer`);
  }
  let folders: string[] = [];
  try {
    folders = (await git.run(['ls-tree', '-d', '--name-only', `${main}:problems`])).split('\n').filter(Boolean);
  } catch {
    // no problems/ on main
  }
  for (const folder of folders) if (ids.has(folder)) leaks.push(`problems/${folder}/ is on main`);
  return leaks;
}

/**
 * The codebank as `compile` sees it: main (the working tree, or main as committed when a ticket branch
 * is checked out) and every ticket. Anything a check would fail on in a ticket's problem.yaml stops it.
 */
export async function openCodebank(root: string, git: Git, work: string): Promise<{ codebank: LoadedCodebank; base?: TreeSource; tickets: TicketSet }> {
  const tickets = await readTickets(git, loadCodebankSpec(root));
  const problems: string[] = [];
  for (const [id, branches] of tickets.scan.duplicates) problems.push(`${id} has ${branches.length} branches (${branches.join(', ')})`);
  for (const [id, loaded] of tickets.loaded) {
    problems.push(...loaded.issues.map((issue) => `${id}: ${issue}`));
    problems.push(...loaded.mismatches.map((mismatch) => `${id}: problem.yaml ${mismatch.field} isn't ${mismatch.branch}`));
  }
  if (problems.length) throw new TicketError(`${problems.join('; ')}. Run reneplane-local codebank check`);
  const { current, main } = tickets.scan;
  const base = current && parseTicketBranch(current) && main ? await materialize(git, (await git.run(['rev-parse', `${main}^{tree}`])).trim(), join(work, 'main-tree')) : undefined;
  const ids = ticketIds(tickets);
  return { codebank: loadCodebank(base?.root ?? root, { skip: (folder) => ids.has(folder) }), base, tickets };
}
