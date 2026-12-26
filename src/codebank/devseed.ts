import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Git } from '../mission/git.js';
import { ADAPTERS, migrationFiles } from './adapters.js';
import { matchesAny } from './patch.js';
import { parseSeed, seedSql } from './seed.js';
import type { LoadedCodebank } from './spec.js';
import { currentBranch, parseTicketBranch, scanBranches, trailerCommits } from './tickets.js';

/**
 * `reneplane-local codebank seed`: the generated seed, for running a codebank's own files (a Docker
 * setup, the visible tests on the raw checkout) instead of a learner tree. Learner trees get theirs
 * when they're projected (project.ts); this writes the same SQL into stacks/<stack>/<stack seed> of
 * the working tree. It's never committed (the codebank's .gitignore).
 *
 * The seed names the starting code's migrations (its reneplane-seed-after line), so the database is
 * built as a learner's is: those migrations, the seed, then the rest. On main, or any branch that
 * isn't a ticket, that's every migration in the working tree. On a ticket branch it's all but the
 * ones the ticket's own fix commits add: those are what the learner writes, so they come after.
 */

export interface DevSeeds {
  /** The checked-out branch; null on a detached HEAD */
  branch: string | null;
  /** The ticket the branch is, when it is one */
  ticket: string | null;
  seeds: { stack: string; file: string; after?: string[]; learners: string[] }[];
}

export async function writeDevSeeds(codebank: LoadedCodebank, git: Git, stacks?: string[]): Promise<DevSeeds> {
  if (!codebank.spec.seed) throw new Error('codebank.yaml has no seed: there is nothing to generate');
  const seed = parseSeed(readFileSync(join(codebank.root, ...codebank.spec.seed.split('/')), 'utf8'), codebank.spec.seed);
  const branch = await currentBranch(git);
  const ticket = branch ? parseTicketBranch(branch) : null;
  const fixAdded = ticket ? await pathsFixesAdd(git, branch!, ticket.id) : [];
  const seeds: DevSeeds['seeds'] = [];
  for (const stack of stacks ?? Object.keys(codebank.spec.stacks)) {
    const spec = codebank.spec.stacks[stack];
    if (!spec) throw new Error(`No stack ${stack} in codebank.yaml`);
    if (!spec.seed) continue;
    const tree = join(codebank.root, 'stacks', stack);
    const glob = ADAPTERS[spec.adapter].migrations;
    const prefix = `stacks/${stack}/`;
    const learners = glob ? fixAdded.filter((path) => path.startsWith(prefix) && matchesAny(path.slice(prefix.length), [glob])).map((path) => basename(path)) : [];
    const after = migrationFiles(spec.adapter, tree)?.filter((name) => !learners.includes(name));
    const file = join(tree, ...spec.seed.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, seedSql(seed, spec.engine, undefined, after));
    seeds.push({ stack, file, after, learners: learners.sort() });
  }
  return { branch, ticket: ticket?.id ?? null, seeds };
}

/** Codebank paths that `id`'s own fix commits (Reneplane-Problem: <id> on main..<branch>) add */
async function pathsFixesAdd(git: Git, branch: string, id: string): Promise<string[]> {
  const { main } = await scanBranches(git);
  if (!main) throw new Error(`${branch} is a ticket branch, but there is no main to compare it with`);
  const fixes = (await trailerCommits(git, [`${main}..HEAD`])).filter((commit) => commit.fixes.includes(id));
  const paths: string[] = [];
  for (const commit of fixes) {
    const out = await git.run(['diff-tree', '-r', '--no-commit-id', '--name-only', '--diff-filter=A', '-z', commit.sha]);
    paths.push(...out.split('\0').filter(Boolean));
  }
  return paths;
}
