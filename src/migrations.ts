/**
 * Migrations run in the order of the number their file name starts with, on every stack: the starting
 * code's, then the seed, then the learner's. The stacks' own tools (npm run migrate, Alembic, Flyway,
 * EF Core) do the running, and each has its own idea of order, so this checks that the learner's files
 * leave only one: the numbers' order.
 *
 * The grader checks the same rules (reneplane-grader/grade/lib/migrations.mjs), and the workspace's
 * New migration dialog writes files that keep them (reneplane-workspace-web/src/lib/migrations.ts).
 * Change the three together.
 */

type Kind = 'sql' | 'alembic' | 'flyway' | 'ef';

const KINDS: { kind: Kind; file: RegExp; prefix: RegExp; example: string }[] = [
  { kind: 'sql', file: /^(?:.*\/)?db\/migrations\/([^/]+\.sql)$/, prefix: /^(\d+)_./, example: '002_add_email.sql' },
  { kind: 'alembic', file: /^(?:.*\/)?alembic\/versions\/((?!__init__\.py$)[^/]+\.py)$/, prefix: /^(\d+)_./, example: '0002_add_email.py' },
  // Repeatable (R__) and undo (U2__) scripts have no place in the order
  { kind: 'flyway', file: /^(?:.*\/)?db\/migration\/((?![RU][^/]*__)[^/]+\.sql)$/, prefix: /^V(\d+)__./, example: 'V2__add_email.sql' },
  { kind: 'ef', file: /^(?:.*\/)?Migrations\/((?!\w+ModelSnapshot\.cs$)[^/.]+\.cs)$/, prefix: /^(\d{14})_./, example: '20261120065755_AddEmail.cs' },
];

interface Migration {
  kind: Kind;
  path: string;
  folder: string;
  name: string;
  /** The number the name starts with; null when it has none */
  number: number | null;
  example: string;
}

/** What a repo path is as a migration, or null when it isn't one (EF Core's designer and snapshot files aren't) */
export function migrationAt(path: string): Migration | null {
  for (const { kind, file, prefix, example } of KINDS) {
    const name = file.exec(path)?.[1];
    if (!name) continue;
    const number = prefix.exec(name)?.[1];
    return { kind, path, folder: path.slice(0, -name.length - 1), name, number: number === undefined ? null : Number(number), example };
  }
  return null;
}

/** The migrations among `paths`, in the order they run; ones without a number come last */
export function migrationsIn(paths: string[]): Migration[] {
  return paths
    .map(migrationAt)
    .filter((migration) => migration !== null)
    .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || (a.name < b.name ? -1 : 1));
}

const revisionOf = (text: string) => /^revision\b[^=\n]*=\s*["']([^"']+)["']/m.exec(text)?.[1] ?? null;
const downRevisionOf = (text: string) => /^down_revision\b[^=\n]*=\s*["']([^"']+)["']/m.exec(text)?.[1] ?? null;

/**
 * What stops the migrations in `files` (path to content) from running in the order of their numbers.
 * Only files that aren't in `starter` are judged; with an empty starter, all of them.
 */
export function migrationIssues(files: Record<string, string>, starter: Iterable<string> = []): string[] {
  const starting = new Set(starter);
  const issues: string[] = [];
  const folders = new Map<string, Migration[]>();
  for (const migration of migrationsIn(Object.keys(files))) folders.set(migration.folder, [...(folders.get(migration.folder) ?? []), migration]);

  for (const migrations of folders.values()) {
    const isNew = ({ path }: Migration) => !starting.has(path);
    const old = migrations.filter((migration) => !isNew(migration));
    const last = old.filter(({ number }) => number !== null).at(-1);
    const before = issues.length;
    const seen = new Map<number, Migration>();
    for (const migration of old) if (migration.number !== null) seen.set(migration.number, migration);

    for (const migration of migrations.filter(isNew)) {
      const { name, number, example } = migration;
      if (number === null) {
        issues.push(`${name}: a migration's name starts with its number, like ${example}`);
        continue;
      }
      const same = seen.get(number);
      if (same) issues.push(`${name}: ${same.name} already has this number`);
      else if (last && number < last.number!) issues.push(`${name}: its number must be higher than the last existing migration's (${last.name})`);
      else seen.set(number, migration);
    }
    // The rest compares neighbours, which only means something once the numbers are right
    if (issues.length > before || !migrations.some(isNew)) continue;

    if (migrations[0]!.kind === 'alembic') {
      // Alembic follows down_revision, not the file name: each new file must come after the one before it
      const parents = new Set(old.map(({ path }) => downRevisionOf(files[path]!)));
      const heads = old.map(({ path }) => revisionOf(files[path]!)).filter((revision) => revision !== null && !parents.has(revision));
      let previous = heads[0] ?? null;
      for (const { path, name } of migrations.filter(isNew)) {
        const down = downRevisionOf(files[path]!);
        if (down !== previous) issues.push(`${name}: down_revision must be ${previous === null ? 'None' : `"${previous}"`}, the migration before it`);
        const revision = revisionOf(files[path]!);
        if (revision === null) issues.push(`${name}: it has no revision = "…" line`);
        previous = revision;
      }
    }
    if (migrations[0]!.kind === 'ef') {
      // EF Core orders by the id in the [Migration] attribute, not the file name
      for (const { path, name } of migrations.filter(isNew)) {
        const id = name.slice(0, -'.cs'.length);
        const code = `${files[path]}\n${files[path.replace(/\.cs$/, '.Designer.cs')] ?? ''}`;
        const attribute = /\[Migration\("([^"]+)"\)\]/.exec(code)?.[1];
        if (attribute !== id) issues.push(`${name}: its [Migration] attribute must say "${id}"${attribute ? `, not "${attribute}"` : ' (is the .Designer.cs file missing?)'}`);
      }
    }
  }
  return issues;
}
