/**
 * The stacks a codebank can be built on, in one list: the frontends, the backends, the databases, and
 * the combinations that exist as templates. `codebank new` builds its menus from this list and offers
 * only combinations marked `available`, so an author can never pick something the workspace can't run.
 *
 * Adding a stack: build its four pieces (docs/ADDING-A-STACK.md), then add its entry to STACKS (and a
 * backend, database or frontend below if it is new). test/codebank-new.test.ts keeps this list and
 * templates/stacks/ in step: every available stack needs a template, and every template an entry.
 */

export type StackStatus = 'available' | 'beta';

export interface Option {
  id: string;
  label: string;
  /** One short line shown beside the label */
  detail?: string;
}

export const FRONTENDS: Option[] = [{ id: 'react', label: 'React · Vite', detail: 'TypeScript; one frontend shared by every stack' }];

export const BACKENDS: Option[] = [
  { id: 'node', label: 'Node · Express', detail: 'Node 22, TypeScript' },
  { id: 'python', label: 'Python · FastAPI', detail: 'Python 3.12, uv' },
  { id: 'java', label: 'Java · Spring Boot', detail: 'Java 21, Maven' },
  { id: 'dotnet', label: '.NET · ASP.NET Core', detail: '.NET 10' },
];

export const DATABASES: Option[] = [
  { id: 'postgres', label: 'PostgreSQL' },
  { id: 'mysql', label: 'MySQL' },
  { id: 'sqlserver', label: 'SQL Server', detail: 'checking it locally needs Docker' },
];

export interface Stack {
  /** The stack id authors and learners see: templates/stacks/<id>, stacks/<id>/ in a codebank */
  id: string;
  frontend: string;
  backend: string;
  /** Matches the template's `engine` */
  database: string;
  status: StackStatus;
}

export const STACKS: Stack[] = [
  { id: 'node-postgres', frontend: 'react', backend: 'node', database: 'postgres', status: 'available' },
  { id: 'python-postgres', frontend: 'react', backend: 'python', database: 'postgres', status: 'available' },
  { id: 'java-mysql', frontend: 'react', backend: 'java', database: 'mysql', status: 'available' },
  { id: 'dotnet-sqlserver', frontend: 'react', backend: 'dotnet', database: 'sqlserver', status: 'available' },
];

const available = (stack: Stack) => stack.status === 'available';
const byId = (options: Option[], id: string) => options.find((option) => option.id === id);

/** Frontends with at least one available stack */
export function frontends(): Option[] {
  return FRONTENDS.filter((frontend) => STACKS.some((stack) => available(stack) && stack.frontend === frontend.id));
}

/** Backends that run with this frontend */
export function backendsFor(frontend: string): Option[] {
  return BACKENDS.filter((backend) => STACKS.some((stack) => available(stack) && stack.frontend === frontend && stack.backend === backend.id));
}

/** Databases this backend runs with, under this frontend */
export function databasesFor(frontend: string, backend: string): Option[] {
  return DATABASES.filter((database) =>
    STACKS.some((stack) => available(stack) && stack.frontend === frontend && stack.backend === backend && stack.database === database.id),
  );
}

/** The available stack for a frontend, backend and database, if there is one */
export function stackFor(frontend: string, backend: string, database: string): Stack | undefined {
  return STACKS.find((stack) => available(stack) && stack.frontend === frontend && stack.backend === backend && stack.database === database);
}

export function availableStack(id: string): Stack | undefined {
  return STACKS.find((stack) => available(stack) && stack.id === id);
}

/** "Python · FastAPI · PostgreSQL" */
export function stackLabel(stack: Stack): string {
  return [byId(BACKENDS, stack.backend)?.label, byId(DATABASES, stack.database)?.label].filter(Boolean).join(' · ');
}

export function frontendLabel(id: string): string {
  return byId(FRONTENDS, id)?.label ?? id;
}
