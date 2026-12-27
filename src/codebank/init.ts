import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import type { Prompter } from './new.js';
import { gitFor } from './repo.js';
import { Difficulty, loadCodebankSpec, type Adapter } from './spec.js';
import { currentBranch, parseTicketBranch } from './tickets.js';

/**
 * Starting points. `codebank init` copies a minimal healthy product per stack (a small "Notes" app with
 * one example problem) from templates/, so a new codebank passes `codebank check` from its first
 * commit and an author only replaces the product. `problem new` starts a ticket on its branch.
 */

/** templates/ next to the bundled agent (release zip) or at the repo root (running from source) */
export function templatesDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, 'templates'), join(here, '..', 'templates'), join(here, '..', '..', 'templates')]) {
    if (existsSync(join(candidate, 'codebank'))) return candidate;
  }
  throw new Error('The codebank templates are missing from this installation');
}

export function availableTemplates(): string[] {
  const stacks = join(templatesDir(), 'stacks');
  return existsSync(stacks) ? readdirSync(stacks, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
}

/** The codebank's id from its product name: "Fin Track" → "fin-track" (the repository is codebank-<id>) */
export function codebankId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function initCodebank(target: string, name: string, stacks: string[]): void {
  if (existsSync(target) && readdirSync(target).length) throw new Error(`${target} isn't empty`);
  const templates = templatesDir();
  const known = availableTemplates();
  const unknown = stacks.filter((stack) => !known.includes(stack));
  if (unknown.length) throw new Error(`No template for ${unknown.join(', ')}. Templates: ${known.join(', ')}`);
  const id = codebankId(name);

  mkdirSync(target, { recursive: true });
  cpSync(join(templates, 'codebank'), target, { recursive: true });
  for (const stack of stacks) cpSync(join(templates, 'stacks', stack), join(target, 'stacks', stack), { recursive: true });

  // codebank.yaml lists the chosen stacks, each described by its template's stack.yaml
  const stackEntries = Object.fromEntries(stacks.map((stack) => [stack, JSON.parse(readFileSync(join(templates, 'stacks', stack, '..', `${stack}.json`), 'utf8')) as unknown]));
  const spec = { format: 1, id, name, description: `${name}, a Reneplane codebank`, stacks: stackEntries, mounts: { frontend: 'shared/frontend' }, seed: 'shared/seed/seed.json' };
  writeFileSync(join(target, 'codebank.yaml'), `# ${name}: see docs/CODEBANK.md in reneplane-sandbox-agent for every field\n${stringify(spec)}`);

  // The example problem covers exactly the chosen stacks
  const problemFile = join(target, 'problems', 'NOTE-1', 'problem.yaml');
  if (existsSync(problemFile)) {
    const text = readFileSync(problemFile, 'utf8');
    // Keep the chosen stacks' entries; the block must still end with a line break before the next key
    const kept = text.replace(/^stacks:\n([\s\S]*?)(?=^\S)/m, (block) =>
      `${block
        .replace(/\n+$/, '')
        .split(/\n(?=  \S)/)
        .filter((entry, index) => index === 0 || stacks.some((stack) => entry.trimStart().startsWith(`${stack}:`)))
        .join('\n')}\n`,
    );
    writeFileSync(problemFile, kept);
  }
}

/** What a learner may change, by stack kind, until the author narrows it in problem.yaml */
const DEFAULT_ALLOW: Record<Adapter, string[]> = {
  node: ['backend/src/**', 'backend/test/**', 'db/migrations/*.sql', 'frontend/src/**'],
  python: ['backend/app/**', 'backend/alembic/versions/*.py', 'backend/tests/**', 'frontend/src/**'],
  'java-maven': ['backend/src/main/java/**', 'backend/src/main/resources/db/migration/*.sql', 'backend/src/test/**', 'frontend/src/**'],
  dotnet: ['backend/**/*.cs', 'frontend/src/**'],
  sql: ['answer.sql'],
};

export interface NewProblemOptions {
  root: string;
  /** Optional: when given, it must be the branch's ID */
  id?: string;
  title?: string;
  difficulty?: string;
}

const BRIEF = (title: string) => `# ${title}

<!-- What the learner reads: the ticket, as a teammate would write it. -->

## Steps to reproduce

1.

## Expected

## Actual

## Acceptance criteria

- [ ]
`;

const HIDDEN = (id: string, title: string) => `/**
 * ${id} "${title}": the hidden checks, the same for every stack.
 *
 * Black-box: each one calls the learner's running API or reads the database. They run in order on one
 * database. Plain ESM with no imports: this file runs inside the grader's judge container.
 *
 * \`t\` is the judge's harness: get(path), post(path, body?), put/patch(path, body?), delete(path), request(method, path, body?),
 * db.query(sql, params), engine, column(table, column), open(path) for a page on the site, check(ok, message), fail(message).
 */

export const behaviours = [
  {
    id: 'replace-me',
    category: 'API contract',
    layer: 'backend',
    name: 'One thing the fix must do',
    async run(t) {
      t.fail('Write this check (docs/CODEBANK.md in reneplane-sandbox-agent, "Hidden checks")');
    },
  },
];
`;

/**
 * `problem new` on a ticket branch (hotfix/LIB-7): problems/<ID>/ with problem.yaml (id, type and branch
 * from the branch name, every stack with a default allow list), brief.md and a hidden suite to fill in.
 * It runs no git command: the author commits it with the visible tests (Reneplane-Tests: <ID>).
 */
export async function newProblem(options: NewProblemOptions, prompter: Prompter | null): Promise<{ dir: string; id: string; branch: string }> {
  const spec = loadCodebankSpec(options.root);
  const branch = await currentBranch(await gitFor(options.root));
  const ticket = branch ? parseTicketBranch(branch) : null;
  if (!branch || !ticket) {
    throw new Error(
      `problem new runs on a ticket branch named <type>/<ID> (feature/LIB-1, bug/LIB-2, hotfix/LIB-7); ${branch ? `this is ${branch}` : 'HEAD is detached'}. Start one with: git switch -c feature/<ID> main`,
    );
  }
  if (options.id && options.id !== ticket.id) throw new Error(`This is ${branch}, so the problem is ${ticket.id}, not ${options.id}`);
  const dir = join(options.root, 'problems', ticket.id);
  if (existsSync(dir)) throw new Error(`problems/${ticket.id}/ exists already`);

  const titleProblem = (value: string) => (value.trim().length < 5 || value.trim().length > 120 ? 'Use 5 to 120 characters' : null);
  let title = options.title?.trim();
  if (title && titleProblem(title)) throw new Error(`--title: ${titleProblem(title)}`);
  if (!title) {
    if (!prompter) throw new Error(`problem new needs --title "…" when it can't ask`);
    title = (await prompter.ask(`${ticket.id}'s title (the Missions card shows it)`, { validate: titleProblem })).trim();
  }
  let difficulty = options.difficulty;
  if (difficulty) {
    const parsed = Difficulty.safeParse(difficulty);
    if (!parsed.success) throw new Error(`--difficulty: ${parsed.error.issues[0]!.message}`);
  } else {
    if (!prompter) throw new Error(`problem new needs --difficulty beginner|intermediate|advanced when it can't ask`);
    const levels = Difficulty.options;
    const [picked = 0] = await prompter.choose('Difficulty', levels.map((level) => ({ id: level, label: level })), false);
    difficulty = levels[picked]!;
  }

  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
    .replace(/-$/, '');
  const problem = {
    id: ticket.id,
    slug: words ? `${ticket.id.toLowerCase()}-${words}` : ticket.id.toLowerCase(),
    kind: 'app',
    type: ticket.type,
    title,
    difficulty,
    skills: [],
    brief: 'brief.md',
    branch,
    stacks: Object.fromEntries(Object.entries(spec.stacks).map(([id, stack]) => [id, { allow: DEFAULT_ALLOW[stack.adapter] }])),
    hidden: 'hidden/behaviours.mjs',
  };
  mkdirSync(join(dir, 'hidden'), { recursive: true });
  writeFileSync(
    join(dir, 'problem.yaml'),
    `# ${ticket.id}, started by reneplane-local problem new on ${branch}; review every field (docs/CODEBANK.md in\n` +
      `# reneplane-sandbox-agent). id, type and branch must match the branch; codebank check adds layers from the fix.\n${stringify(problem)}`,
  );
  writeFileSync(join(dir, 'brief.md'), BRIEF(title));
  writeFileSync(join(dir, 'hidden', 'behaviours.mjs'), HIDDEN(ticket.id, title));
  return { dir, id: ticket.id, branch };
}
