import { writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { checkCodebank, type CheckResult } from './check.js';
import { compileRelease, scratch } from './compile.js';
import { writeDevSeeds } from './devseed.js';
import { gitFor } from './repo.js';
import { loadCodebank } from './spec.js';
import { initCodebank, newProblem } from './init.js';
import { newCodebank, terminalPrompter, type Prompter } from './new.js';
import { currentBranch, openCodebank } from './tickets.js';
import { frontendLabel, stackLabel, STACKS } from './stacks.js';
import { sendReport, uploadRelease, type EngineTarget } from './upload.js';
import { runFile } from '../util/process.js';

/**
 * reneplane-local codebank <command>     (run inside a codebank checkout, or pass --dir)
 *
 *   check [--quick] [--stack s,…] [--problem ID,…] [--json report.json] [--keep] [--report <engine>] [--yes]
 *         [--grader <reneplane-grader>]
 *                       is this repository fit to connect to the workspace? (--yes: write what the
 *                       branch names and fixes say into problem.yaml without asking; --grader or
 *                       RENEPLANE_GRADER: also run the hidden tests with the grader's runner, in Docker)
 *   compile --out <dir> [--release v2026.11.1] [--stack s,…] [--problem ID,…] [--keep] [--upload <engine>]
 *                       build the starter and grader bundles and release.json (and send them to the engine)
 *   upload --out <dir> --engine <url>     send a compiled release (CI: GitHub OIDC; locally: --dev-token)
 *   new [<dir>] [--name <Name>] [--frontend react] [--stack <id>,…] [--check|--no-check] [--github|--no-github]
 *       [--org reneplane] [--yes]
 *                       a new codebank with menus: stacks, the template, the first commit, the check,
 *                       the GitHub repository (src/codebank/new.ts); flags answer the questions
 *   seed [--stack s,…]  write each stack's generated seed (stacks/<stack>/db/seed.sql) into the working
 *                       tree, for running the codebank's own files (Docker, tests); not committed
 *                       (src/codebank/devseed.ts)
 *   stacks              the stacks a codebank can use (src/codebank/stacks.ts)
 *   init <dir> --name <Name> --stack <id> [--stack <id>…]
 *                       only the template copy, no git, check or GitHub
 *
 * reneplane-local problem new [<ID>] [--title "…"] [--difficulty beginner|intermediate|advanced] [--dir <codebank>]
 *                       on a ticket branch (feature/LIB-1, bug/LIB-2, hotfix/LIB-7): start problems/<ID>/
 */

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function list(args: string[], name: string): string[] | undefined {
  const values = args.flatMap((arg, index) => (arg === `--${name}` && args[index + 1] ? args[index + 1]!.split(',') : []));
  return values.length ? values : undefined;
}

/** --report/--upload/--engine <url>, with --audience (default from the host) and --dev-token for a local engine */
function engineTarget(args: string[], name: string): EngineTarget | null {
  const url = option(args, name);
  if (!url) return null;
  const audience = option(args, 'audience') ?? (new URL(url).hostname.includes('staging') ? 'reneplane-engine-staging' : 'reneplane-engine');
  return { url, audience, devToken: option(args, 'dev-token') ?? process.env.RENEPLANE_ENGINE_DEV_TOKEN };
}

const MARK: Record<CheckResult['status'], string> = { pass: '✓', fail: '✗', warn: '!', skip: '-' };

function printResult(result: CheckResult): void {
  const time = result.durationMs ? ` (${Math.round(result.durationMs / 1000)} s)` : '';
  console.log(`${MARK[result.status]} ${result.title}${time}${result.detail ? `\n    ${result.detail}` : ''}`);
  if (result.status === 'fail' && result.log?.length) {
    console.log(`    last output:\n${result.log.map((line) => `      ${line}`).join('\n')}`);
  }
}

/** The first argument that is neither a flag nor a flag's value */
function positional(args: string[]): string | undefined {
  return args.find((arg, index) => !arg.startsWith('--') && !(args[index - 1]?.startsWith('--') && VALUED.has(args[index - 1]!)));
}

/** Flags that take a value (the rest are switches like --quick or --yes) */
const VALUED = new Set(['--dir', '--name', '--stack', '--problem', '--json', '--report', '--out', '--release', '--upload', '--engine', '--audience', '--dev-token', '--frontend', '--org', '--title', '--difficulty', '--grader']);

const unanswerable = (): never => {
  throw new Error('codebank new has a question it can only ask in a terminal; pass the answer as a flag');
};

/** `codebank check`: prints each result and the verdict; true when Reneplane-ready */
async function runCheck(dir: string, rest: string[]): Promise<boolean> {
  // The terminal is opened only if the check has a question (codebank new may hold it already)
  const terminal: { prompter?: Prompter & { close(): void } } = {};
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const graderDir = option(rest, 'grader') ?? process.env.RENEPLANE_GRADER;
  const confirm = rest.includes('--yes') ? async () => true : interactive ? async (question: string) => (terminal.prompter ??= await terminalPrompter()).confirm(question, true) : undefined;
  const report = await checkCodebank({
    root: dir,
    level: rest.includes('--quick') ? 'quick' : 'full',
    stacks: list(rest, 'stack'),
    problems: list(rest, 'problem'),
    gitFor,
    keep: rest.includes('--keep'),
    confirm,
    grader: graderDir ? resolve(graderDir) : undefined,
    onResult: printResult,
    onProgress: (line) => console.log(`  … ${line}`),
  }).finally(() => terminal.prompter?.close());
  const json = option(rest, 'json');
  if (json) writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\n${report.summary} (${Math.round(report.durationMs / 1000)} s)`);
  const engine = engineTarget(rest, 'report');
  if (engine && report.codebank !== 'unknown') {
    // The branch matters to a local engine only (CI's token says which ref it is)
    const branch = await currentBranch(await gitFor(dir));
    const sent = await sendReport(engine, report, loadCodebank(dir).spec.name, branch ? `refs/heads/${branch}` : undefined);
    console.log(`Reported to ${engine.url}: codebank ${sent.codebank} is ${sent.status}${sent.status === 'detected' ? ' (an admin connects it in the admin portal)' : ''}`);
  }
  return report.ok;
}

export async function codebankCommand(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  const dir = resolve(option(rest, 'dir') ?? process.cwd());
  switch (command) {
    case 'check':
      return (await runCheck(dir, rest)) ? 0 : 1;
    case 'new': {
      const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      const prompter = interactive ? await terminalPrompter() : null;
      try {
        await newCodebank(
          {
            dir: positional(rest),
            name: option(rest, 'name'),
            frontend: option(rest, 'frontend'),
            stacks: list(rest, 'stack'),
            check: rest.includes('--check') ? true : rest.includes('--no-check') ? false : undefined,
            github: rest.includes('--github') ? true : rest.includes('--no-github') ? false : undefined,
            org: option(rest, 'org'),
            yes: rest.includes('--yes'),
            interactive,
            cwd: process.cwd(),
          },
          prompter ?? { say: (line = '') => console.log(line), ask: unanswerable, choose: unanswerable, confirm: unanswerable },
          {
            run: async (file, args, cwd) => {
              const result = await runFile(file, args, { cwd });
              return result.code === -1 && /ENOENT/.test(result.stderr) ? null : { ...result, code: result.code ?? 1 };
            },
            check: (target) => runCheck(target, []),
          },
        );
      } finally {
        prompter?.close();
      }
      return 0;
    }
    case 'seed': {
      const codebank = loadCodebank(dir);
      const made = await writeDevSeeds(codebank, await gitFor(dir), list(rest, 'stack'));
      for (const seed of made.seeds) {
        console.log(`${relative(dir, seed.file)}: generated from ${codebank.spec.seed}`);
        if (seed.after) console.log(`    the seed comes after: ${seed.after.join(', ') || 'no migration (before every one)'}`);
        if (seed.learners.length) console.log(`    then ${made.ticket}'s own migrations (its fix commits add them): ${seed.learners.join(', ')}`);
      }
      if (!made.seeds.length) console.log('No stack has a seed file (codebank.yaml stacks.<stack>.seed)');
      console.log(`\nOn ${made.branch ?? 'a detached HEAD'}. Run it again after switching branches or editing ${codebank.spec.seed}; the file is not committed.`);
      return 0;
    }
    case 'stacks': {
      console.log('Stacks a codebank can use (reneplane-local codebank new offers these):\n');
      for (const stack of STACKS.filter((candidate) => candidate.status === 'available')) {
        console.log(`  ${stack.id.padEnd(18)} ${frontendLabel(stack.frontend)} · ${stackLabel(stack)}`);
      }
      console.log('\nAdding one: docs/ADDING-A-STACK.md in reneplane-sandbox-agent');
      return 0;
    }
    case 'compile': {
      const out = option(rest, 'out');
      if (!out) throw new Error('compile needs --out <dir>');
      const git = await gitFor(dir);
      const work = scratch('reneplane-compile-');
      const { codebank, base, tickets } = await openCodebank(dir, git, work);
      const release = await compileRelease(
        { codebank, git, gitFor, work, base, tickets, onProgress: (line) => console.log(`  … ${line}`) },
        resolve(out),
        { release: option(rest, 'release') ?? 'dev', problems: list(rest, 'problem'), stacks: list(rest, 'stack') },
      );
      for (const problem of release.problems) {
        for (const variant of problem.variants) {
          console.log(`${problem.id} ${variant.variant}: starter ${variant.starter.sha256.slice(0, 12)} (${Math.round(variant.starter.size / 1024)} KB), grader ${variant.grader.sha256.slice(0, 12)}, requires ${variant.requires.join(' ') || 'nothing'}`);
        }
      }
      if (!rest.includes('--keep')) {
        const { rmSync } = await import('node:fs');
        rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      } else console.log(`work folder kept: ${work}`);
      console.log(`\nwrote ${resolve(out)}/release.json`);
      const engine = engineTarget(rest, 'upload');
      if (engine) await uploadRelease(engine, resolve(out), (line) => console.log(line));
      return 0;
    }
    case 'upload': {
      const out = option(rest, 'out');
      const engine = engineTarget(rest, 'engine');
      if (!out || !engine) throw new Error('Usage: reneplane-local codebank upload --out <compiled dir> --engine <url> [--audience a] [--dev-token t]');
      await uploadRelease(engine, resolve(out), (line) => console.log(line));
      return 0;
    }
    case 'init': {
      const target = positional(rest);
      const name = option(rest, 'name');
      const stacks = list(rest, 'stack');
      if (!target || !name || !stacks) throw new Error('Usage: reneplane-local codebank init <dir> --name <Name> --stack <id> [--stack <id>…]');
      initCodebank(resolve(target), name, stacks);
      console.log(`Created ${resolve(target)}. Next: cd into it, git init -b main, commit, then reneplane-local codebank check`);
      console.log('(reneplane-local codebank new does all of that for you, with menus)');
      return 0;
    }
    default:
      console.error('Usage: reneplane-local codebank new|check|compile|upload|seed|init|stacks (see src/codebank/cli.ts)');
      return 2;
  }
}

export async function problemCommand(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command !== 'new') {
    console.error('Usage: reneplane-local problem new [<ID>] [--title "…"] [--difficulty beginner|intermediate|advanced] [--dir <codebank>]   (on a ticket branch)');
    return 2;
  }
  if (rest.includes('--from-commit')) {
    throw new Error('--from-commit is gone: a ticket lives on its own branch now. Switch to it (git switch -c hotfix/<ID> main) and run reneplane-local problem new there');
  }
  const title = option(rest, 'title');
  const difficulty = option(rest, 'difficulty');
  const prompter = process.stdin.isTTY && process.stdout.isTTY && (!title || !difficulty) ? await terminalPrompter() : null;
  try {
    const made = await newProblem({ root: resolve(option(rest, 'dir') ?? process.cwd()), id: positional(rest), title, difficulty }, prompter);
    console.log(`Wrote problems/${made.id}/ (problem.yaml, brief.md, hidden/behaviours.mjs) on ${made.branch}.`);
    console.log('Next: fill in the brief and the hidden checks, write the visible tests, then commit them together:');
    console.log(`  git add problems/${made.id} <your visible tests>`);
    console.log(`  git commit -m "${made.id}: visible tests" --trailer "Reneplane-Tests: ${made.id}"`);
    console.log(`Then the fix, with --trailer "Reneplane-Problem: ${made.id}", and reneplane-local codebank check.`);
  } finally {
    prompter?.close();
  }
  return 0;
}
