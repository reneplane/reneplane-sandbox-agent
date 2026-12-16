import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { codebankId, initCodebank } from './init.js';
import {
  availableStack,
  backendsFor,
  databasesFor,
  frontendLabel,
  frontends,
  stackFor,
  stackLabel,
  type Option,
  type Stack,
} from './stacks.js';

/**
 * `reneplane-local codebank new`: a new codebank in one sitting. It asks for the product's name, the
 * folder, the frontend and one or more backend + database pairs (only combinations from stacks.ts),
 * then creates the codebank from the templates, makes its first commit, and offers to run the full
 * check and to create the private GitHub repository. Every answer can also be given as a flag, so it
 * runs unattended (CI, scripts):
 *
 *   codebank new [<dir>] [--name <Name>] [--frontend react] [--stack <id>[,<id>…]]
 *                [--check | --no-check] [--github | --no-github] [--org reneplane] [--yes]
 *
 * The questions and the programs it runs are passed in (Prompter, Tools), so tests drive it without a
 * terminal, git or GitHub.
 */

export interface Prompter {
  say(line?: string): void;
  /** Asks until `validate` returns null; an empty answer takes `fallback` */
  ask(question: string, options?: { fallback?: string; validate?: (answer: string) => string | null }): Promise<string>;
  /** Indexes into `options`: exactly one, or (multiple) one or more */
  choose(question: string, options: Option[], multiple: boolean): Promise<number[]>;
  confirm(question: string, fallback: boolean): Promise<boolean>;
}

export interface Tools {
  /** Runs a program in `cwd`; null when it isn't installed */
  run(file: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string } | null>;
  /** The full `codebank check`, printed as it runs; true when Reneplane-ready */
  check(dir: string): Promise<boolean>;
}

export interface NewOptions {
  dir?: string;
  name?: string;
  frontend?: string;
  stacks?: string[];
  check?: boolean;
  github?: boolean;
  org?: string;
  /** Skip the confirmation before creating */
  yes?: boolean;
  /** A person is answering; without one, missing answers are errors */
  interactive: boolean;
  cwd: string;
}

export interface NewResult {
  dir: string;
  id: string;
  stacks: string[];
  committed: boolean;
  checked: boolean | null;
  pushed: boolean;
}

const COMMIT_MESSAGE = 'Initial import from the Reneplane template';

function emptyOrMissing(dir: string): boolean {
  return !existsSync(dir) || readdirSync(dir).length === 0;
}

export async function newCodebank(options: NewOptions, prompter: Prompter, tools: Tools): Promise<NewResult> {
  const { say } = prompter;
  const need = (what: string, flag: string) => {
    if (!options.interactive) throw new Error(`codebank new needs ${what} (${flag}) when it can't ask`);
  };

  // Flags are checked before any question, so a typo fails at once
  const flagStacks = options.stacks?.map((stackId) => {
    const stack = availableStack(stackId);
    if (!stack) throw new Error(`No stack "${stackId}". Run reneplane-local codebank stacks to see them`);
    if (options.frontend && stack.frontend !== options.frontend) throw new Error(`${stackId} doesn't use the ${options.frontend} frontend`);
    return stack;
  });

  // 1. The product's name, which gives the codebank's id
  const nameProblem = (name: string) => (!name.trim() ? 'Give the product a name' : !codebankId(name) ? 'Use at least one letter or digit' : null);
  let name = options.name?.trim();
  if (name && nameProblem(name)) throw new Error(`--name: ${nameProblem(name)}`);
  if (!name) {
    need('a name', '--name <Name>');
    name = (await prompter.ask('Product name (for example FinTrack)', { validate: nameProblem })).trim();
  }
  const id = codebankId(name);

  // 2. Where it goes: an empty or new folder
  const dirProblem = (value: string) => (emptyOrMissing(resolve(options.cwd, value)) ? null : `${resolve(options.cwd, value)} isn't empty; pick another folder`);
  let dir: string;
  if (options.dir) {
    const problem = dirProblem(options.dir);
    if (problem) throw new Error(problem);
    dir = resolve(options.cwd, options.dir);
  } else if (options.interactive) {
    dir = resolve(options.cwd, await prompter.ask('Folder', { fallback: `codebank-${id}`, validate: dirProblem }));
  } else {
    dir = resolve(options.cwd, `codebank-${id}`);
    const problem = dirProblem(dir);
    if (problem) throw new Error(problem);
  }

  // 3. The stacks: from flags, or frontend → backends → a database for each
  let stacks: Stack[];
  if (flagStacks?.length) {
    stacks = flagStacks;
  } else {
    need('at least one stack', '--stack <id>');
    const offered = frontends();
    let frontend = options.frontend;
    if (frontend && !offered.some((option) => option.id === frontend)) throw new Error(`No frontend "${frontend}". Frontends: ${offered.map((option) => option.id).join(', ')}`);
    if (!frontend) {
      if (offered.length === 1) {
        frontend = offered[0]!.id;
        say(`Frontend: ${offered[0]!.label} (the only one so far)`);
      } else {
        frontend = offered[(await prompter.choose('Frontend', offered, false))[0]!]!.id;
      }
    }
    const backends = backendsFor(frontend);
    const picked = await prompter.choose('Backends (one is enough; pick more to offer tickets in several languages)', backends, true);
    stacks = [];
    for (const index of picked) {
      const backend = backends[index]!;
      const databases = databasesFor(frontend, backend.id);
      let database = databases[0]!;
      if (databases.length === 1) say(`${backend.label}: ${database.label} (the database it supports)`);
      else database = databases[(await prompter.choose(`Database for ${backend.label}`, databases, false))[0]!]!;
      stacks.push(stackFor(frontend, backend.id, database.id)!);
    }
  }
  const stackIds = [...new Set(stacks.map((stack) => stack.id))];

  // 4. Confirm, then create
  say('');
  say(`  ${name} (codebank-${id})`);
  say(`  folder    ${dir}`);
  say(`  frontend  ${frontendLabel(stacks[0]!.frontend)}`);
  const idWidth = Math.max(...stacks.map((stack) => stack.id.length));
  for (const stack of stacks) say(`  stack     ${stack.id.padEnd(idWidth)}  ${stackLabel(stack)}`);
  say('');
  if (options.interactive && !options.yes && !(await prompter.confirm('Create it?', true))) throw new Error('Nothing created');

  initCodebank(dir, name, stackIds);
  say(`Created ${dir} from the Notes template, with the example ticket NOTE-1.`);

  // 5. The first commit: the checker reads the repository through git
  const result: NewResult = { dir, id, stacks: stackIds, committed: false, checked: null, pushed: false };
  const git = (args: string[]) => tools.run('git', args, dir);
  const version = await git(['--version']);
  if (!version) {
    say('Git is not installed, so nothing is committed yet. Install Git for Windows (git-scm.com), then in the folder run:');
    say(`  git init -b main && git add -A && git commit -m "${COMMIT_MESSAGE}"`);
  } else {
    const steps = [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', COMMIT_MESSAGE]];
    for (const step of steps) {
      const run = await git(step);
      if (!run || run.code !== 0) {
        const reason = (run?.stderr || run?.stdout || '').trim().split('\n').find(Boolean) ?? `git ${step[0]} failed`;
        say(`Couldn't commit (${reason}).`);
        if (/tell me who you are|user\.(email|name)/i.test(run?.stderr ?? '')) {
          say('Set who you are once, then commit:');
          say('  git config --global user.name "Your Name"');
          say('  git config --global user.email "you@example.com"');
        }
        say(`  cd "${dir}" && git add -A && git commit -m "${COMMIT_MESSAGE}"`);
        break;
      }
      if (step[0] === 'commit') result.committed = true;
    }
    if (result.committed) {
      // Say whose name is on it: git's global identity is easy to forget (a work email on a personal project)
      const author = (await git(['log', '-1', '--format=%an <%ae>']))?.stdout.trim();
      say(`Committed "${COMMIT_MESSAGE}" on main${author ? ` as ${author}` : ''}.`);
      if (author) say('  Not you? git config user.email "you@example.com", then git commit --amend --reset-author --no-edit');
    }
  }

  // 6. The full check, which proves the starter works on this computer
  if (result.committed) {
    const runCheck =
      options.check ??
      (options.interactive
        ? await prompter.confirm('Run the full check now? The first run downloads the runtimes these stacks need, so it takes a while', true)
        : false);
    if (runCheck) {
      say('');
      result.checked = await tools.check(dir);
    }
  }

  // 7. The private GitHub repository: only after a passing (or skipped) check, never by default
  const repo = `${options.org ?? 'reneplane'}/codebank-${id}`;
  if (result.committed && result.checked !== false) {
    let create = options.github;
    const asking = create === undefined && options.interactive;
    const gh = create || asking ? await tools.run('gh', ['auth', 'status'], dir) : null;
    if (asking && gh?.code === 0) {
      create = await prompter.confirm(`Create the private repository ${repo} on GitHub and push main?`, false);
    }
    if (create) {
      if (!gh) say('The GitHub CLI (gh) is not installed, so the repository was not created.');
      else if (gh.code !== 0) say('The GitHub CLI is not signed in (gh auth login), so the repository was not created.');
      else {
        const made = await tools.run('gh', ['repo', 'create', repo, '--private', '--source', '.', '--remote', 'origin', '--push'], dir);
        if (made?.code === 0) {
          result.pushed = true;
          say(`Created https://github.com/${repo} and pushed main.`);
        } else say(`Couldn't create ${repo}: ${(made?.stderr ?? '').trim().split('\n')[0] ?? 'gh failed'}`);
      }
    }
  }

  // 8. What comes next
  say('');
  say('Next:');
  const next: string[] = [];
  if (!result.committed) next.push('Commit the folder (above), then run reneplane-local codebank check');
  else if (result.checked === false) next.push('Fix what the check reported, then run reneplane-local codebank check again');
  else if (result.checked === null) next.push(`Run the full check: cd "${dir}" then reneplane-local codebank check`);
  next.push('Replace the Notes app with your product, keeping the folders; run reneplane-local codebank check --quick as you go');
  if (!result.pushed) {
    next.push(`Create the private repository ${repo} on GitHub, then: git remote add origin https://github.com/${repo}.git && git push -u origin main`);
  }
  next.push('In the admin portal, Workspace > Codebanks: the first push shows it as Detected; click Connect');
  next.push('Write your first ticket (docs/CODEBANK.md in reneplane-sandbox-agent), then delete NOTE-1');
  next.forEach((line, index) => say(`  ${index + 1}. ${line}`));
  return result;
}

/** Parses "1,3", "1 3" or "all" against `count` options; null when it doesn't make sense */
export function parseChoice(answer: string, count: number, multiple: boolean): number[] | null {
  const text = answer.trim().toLowerCase();
  if (multiple && text === 'all') return Array.from({ length: count }, (_, index) => index);
  const parts = text.split(/[\s,]+/).filter(Boolean);
  if (!parts.length || (!multiple && parts.length > 1)) return null;
  const picked: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const index = Number(part) - 1;
    if (index < 0 || index >= count) return null;
    if (!picked.includes(index)) picked.push(index);
  }
  return picked;
}

/** The terminal's Prompter, on node:readline */
export async function terminalPrompter(): Promise<Prompter & { close(): void }> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const width = (options: Option[]) => Math.max(...options.map((option) => option.label.length));
  return {
    say: (line = '') => console.log(line),
    async ask(question, { fallback, validate } = {}) {
      for (;;) {
        const answer = (await rl.question(`${question}${fallback ? ` [${fallback}]` : ''}: `)).trim() || fallback || '';
        const problem = validate?.(answer) ?? null;
        if (!problem) return answer;
        console.log(`  ${problem}`);
      }
    },
    async choose(question, options, multiple) {
      console.log(`\n${question}`);
      options.forEach((option, index) => console.log(`  ${index + 1}. ${option.label.padEnd(width(options))}  ${option.detail ?? ''}`.trimEnd()));
      const hint = multiple ? (options.length > 1 ? `1-${options.length}, several like 1,3, or all` : '1') : options.length > 1 ? `1-${options.length}` : '1';
      for (;;) {
        const picked = parseChoice(await rl.question(`Pick ${hint}: `), options.length, multiple);
        if (picked) return picked;
        console.log(`  Type ${hint}`);
      }
    },
    async confirm(question, fallback) {
      for (;;) {
        const answer = (await rl.question(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
        if (!answer) return fallback;
        if (['y', 'yes'].includes(answer)) return true;
        if (['n', 'no'].includes(answer)) return false;
      }
    },
    close: () => rl.close(),
  };
}
