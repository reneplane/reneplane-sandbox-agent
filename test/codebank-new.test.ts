import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { availableTemplates, templatesDir } from '../src/codebank/init.js';
import { newCodebank, parseChoice, type NewOptions, type Prompter, type Tools } from '../src/codebank/new.js';
import { backendsFor, databasesFor, frontends, STACKS, stackFor } from '../src/codebank/stacks.js';

const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));
const workDir = () => {
  const root = mkdtempSync(join(tmpdir(), 'reneplane-new-'));
  roots.push(root);
  return root;
};

/** Answers questions from a script, in order, and keeps everything said */
function scripted(answers: Array<string | number[] | boolean>): Prompter & { said: string[]; asked: string[] } {
  const queue = [...answers];
  const said: string[] = [];
  const asked: string[] = [];
  const next = (question: string) => {
    asked.push(question);
    if (!queue.length) throw new Error(`Unexpected question: ${question}`);
    return queue.shift()!;
  };
  return {
    said,
    asked,
    say: (line = '') => void said.push(line),
    ask: async (question, { fallback, validate } = {}) => {
      const answer = (next(question) as string) || fallback || '';
      const problem = validate?.(answer);
      if (problem) throw new Error(problem);
      return answer;
    },
    choose: async (question) => next(question) as number[],
    confirm: async (question) => next(question) as boolean,
  };
}

/** git and gh as fakes: every call is recorded; `programs` decides what is installed and how it answers */
function fakeTools(programs: { git?: boolean; gitCommitError?: string; ghSignedIn?: boolean; check?: boolean } = {}): Tools & { calls: string[]; checked: string[] } {
  const calls: string[] = [];
  const checked: string[] = [];
  return {
    calls,
    checked,
    run: async (file, args) => {
      calls.push(`${file} ${args.join(' ')}`);
      if (file === 'git') {
        if (programs.git === false) return null;
        if (args[0] === 'commit' && programs.gitCommitError) return { code: 128, stdout: '', stderr: programs.gitCommitError };
        if (args[0] === 'log') return { code: 0, stdout: 'Asha Rao <asha@example.com>\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      }
      if (file === 'gh') {
        if (programs.ghSignedIn === undefined) return null;
        if (args[0] === 'auth') return { code: programs.ghSignedIn ? 0 : 1, stdout: '', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      }
      return null;
    },
    check: async (dir) => {
      checked.push(dir);
      return programs.check ?? true;
    },
  };
}

const base = (cwd: string, extra: Partial<NewOptions> = {}): NewOptions => ({ interactive: true, cwd, ...extra });

describe('the list of stacks', () => {
  const ADAPTER: Record<string, string> = { node: 'node', python: 'python', java: 'java-maven', dotnet: 'dotnet' };

  it('matches the templates: every available stack has one, and every template an entry', () => {
    const available = STACKS.filter((stack) => stack.status === 'available').map((stack) => stack.id).sort();
    expect(available).toEqual(availableTemplates());
  });

  it("agrees with each template's adapter and database engine", () => {
    for (const stack of STACKS.filter((candidate) => candidate.status === 'available')) {
      const template = JSON.parse(readFileSync(join(templatesDir(), 'stacks', `${stack.id}.json`), 'utf8')) as { adapter: string; engine: string };
      expect(template.engine, stack.id).toBe(stack.database);
      expect(template.adapter, stack.id).toBe(ADAPTER[stack.backend]);
    }
  });

  it('offers backends per frontend and databases per backend', () => {
    expect(frontends().map((option) => option.id)).toEqual(['react']);
    expect(backendsFor('react').map((option) => option.id)).toEqual(['node', 'python', 'java', 'dotnet']);
    expect(databasesFor('react', 'java').map((option) => option.id)).toEqual(['mysql']);
    expect(stackFor('react', 'python', 'postgres')?.id).toBe('python-postgres');
    expect(stackFor('react', 'python', 'mysql')).toBeUndefined();
  });
});

describe('parseChoice', () => {
  it.each([
    ['2', 4, false, [1]],
    ['1,3', 4, true, [0, 2]],
    ['3 1 3', 4, true, [2, 0]],
    ['all', 3, true, [0, 1, 2]],
    ['1,3', 4, false, null],
    ['5', 4, true, null],
    ['0', 4, true, null],
    ['two', 4, true, null],
    ['', 4, true, null],
  ])('%s of %i (several: %s) → %j', (answer, count, multiple, expected) => {
    expect(parseChoice(answer, count, multiple)).toEqual(expected);
  });
});

describe('codebank new', () => {
  it('asks for the name, folder and stacks, then creates, commits and leaves the check and GitHub to the author', async () => {
    const cwd = workDir();
    // name, folder (the default), backends Node + Python, create, skip the check; gh is signed out, so no GitHub question
    const prompter = scripted(['Fin Track', '', [0, 1], true, false]);
    const tools = fakeTools({ ghSignedIn: false });
    const result = await newCodebank(base(cwd), prompter, tools);

    expect(result.dir).toBe(join(cwd, 'codebank-fin-track'));
    expect(result.stacks).toEqual(['node-postgres', 'python-postgres']);
    expect(result).toMatchObject({ committed: true, checked: null, pushed: false });
    const spec = readFileSync(join(result.dir, 'codebank.yaml'), 'utf8');
    expect(spec).toMatch(/^id: fin-track$/m);
    expect(spec).toMatch(/node-postgres:/);
    expect(spec).not.toMatch(/java-mysql:/);
    // The example ticket covers exactly the chosen stacks
    const problem = readFileSync(join(result.dir, 'problems', 'NOTE-1', 'problem.yaml'), 'utf8');
    expect(problem).toMatch(/python-postgres:/);
    expect(problem).not.toMatch(/dotnet-sqlserver:/);
    expect(tools.calls).toEqual([
      'git --version',
      'git init -q -b main',
      'git add -A',
      'git commit -q -m Initial import from the Reneplane template',
      'git log -1 --format=%an <%ae>',
      'gh auth status',
    ]);
    expect(tools.checked).toEqual([]);
    // The single frontend and each backend's only database are told, not asked
    expect(prompter.said).toContain('Frontend: React · Vite (the only one so far)');
    expect(prompter.said).toContain('Committed "Initial import from the Reneplane template" on main as Asha Rao <asha@example.com>.');
    expect(prompter.said.some((line) => line.includes('Create the private repository reneplane/codebank-fin-track'))).toBe(true);
  });

  it('runs unattended from flags: check, then the private repository', async () => {
    const cwd = workDir();
    const tools = fakeTools({ ghSignedIn: true, check: true });
    const result = await newCodebank(
      base(cwd, { interactive: false, name: 'Ledger', dir: 'ledger', stacks: ['java-mysql'], check: true, github: true }),
      scripted([]),
      tools,
    );
    expect(result).toMatchObject({ id: 'ledger', stacks: ['java-mysql'], committed: true, checked: true, pushed: true });
    expect(tools.checked).toEqual([join(cwd, 'ledger')]);
    expect(tools.calls).toContain('gh repo create reneplane/codebank-ledger --private --source . --remote origin --push');
  });

  it('asks before creating the repository, and does nothing on no', async () => {
    const cwd = workDir();
    const tools = fakeTools({ ghSignedIn: true, check: true });
    // name, folder, Python, create, run the check, no repository
    const prompter = scripted(['Atlas', 'atlas', [1], true, true, false]);
    const result = await newCodebank(base(cwd), prompter, tools);
    expect(result).toMatchObject({ checked: true, pushed: false });
    expect(prompter.asked.at(-1)).toBe('Create the private repository reneplane/codebank-atlas on GitHub and push main?');
    expect(tools.calls.some((call) => call.startsWith('gh repo create'))).toBe(false);
  });

  it("offers no repository when the check fails", async () => {
    const cwd = workDir();
    const tools = fakeTools({ ghSignedIn: true, check: false });
    const result = await newCodebank(base(cwd, { name: 'Broken', dir: 'broken', stacks: ['node-postgres'], yes: true, check: true }), scripted([]), tools);
    expect(result.checked).toBe(false);
    expect(tools.calls.some((call) => call.startsWith('gh'))).toBe(false);
  });

  it('creates the folder without git, and says how to commit, when git is missing', async () => {
    const cwd = workDir();
    const prompter = scripted([]);
    const tools = fakeTools({ git: false });
    const result = await newCodebank(base(cwd, { interactive: false, name: 'Solo', stacks: ['dotnet-sqlserver'] }), prompter, tools);
    expect(result.committed).toBe(false);
    expect(readFileSync(join(result.dir, 'codebank.yaml'), 'utf8')).toMatch(/dotnet-sqlserver:/);
    expect(prompter.said.some((line) => line.includes('Git is not installed'))).toBe(true);
    expect(tools.checked).toEqual([]);
  });

  it("explains how to set git's identity when the commit is refused", async () => {
    const cwd = workDir();
    const prompter = scripted([]);
    const tools = fakeTools({ gitCommitError: 'Author identity unknown\n*** Please tell me who you are.' });
    const result = await newCodebank(base(cwd, { interactive: false, name: 'Who', stacks: ['node-postgres'] }), prompter, tools);
    expect(result.committed).toBe(false);
    expect(prompter.said).toContain('  git config --global user.email "you@example.com"');
  });

  it('refuses a folder with files in it, an unknown stack, and missing answers when it cannot ask', async () => {
    const cwd = workDir();
    mkdirSync(join(cwd, 'taken'));
    writeFileSync(join(cwd, 'taken', 'notes.txt'), 'mine');
    const tools = fakeTools();
    await expect(newCodebank(base(cwd, { name: 'X', dir: 'taken', stacks: ['node-postgres'] }), scripted([]), tools)).rejects.toThrow(/isn't empty/);
    await expect(newCodebank(base(cwd, { name: 'X', stacks: ['go-postgres'] }), scripted([]), tools)).rejects.toThrow(/No stack "go-postgres"/);
    await expect(newCodebank(base(cwd, { interactive: false, stacks: ['node-postgres'] }), scripted([]), tools)).rejects.toThrow(/needs a name/);
    await expect(newCodebank(base(cwd, { interactive: false, name: 'Y' }), scripted([]), tools)).rejects.toThrow(/needs at least one stack/);
    expect(tools.calls).toEqual([]);
  });
});
