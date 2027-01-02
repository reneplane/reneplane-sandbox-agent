import { matchesAny } from './patch.js';
import type { Layer, LoadedCodebank, ProblemSpec } from './spec.js';

/**
 * A fix's layers, for the Missions card: worked out from the learner paths it changes. Under a mount
 * (shared/frontend → frontend/) is frontend; SQL files and migration folders are database; the rest is
 * backend. A stack's `layers:` globs in codebank.yaml win when these guesses are wrong.
 */

const ORDER: Layer[] = ['frontend', 'backend', 'database'];
const DATABASE = [/\.sql$/i, /(^|\/)migrations?\//i, /(^|\/)alembic\/versions\//i];

export function layerOf(codebank: LoadedCodebank, stack: string, path: string): Layer {
  const override = codebank.spec.stacks[stack]?.layers;
  for (const layer of ORDER) {
    const globs = override?.[layer];
    if (globs && matchesAny(path, globs)) return layer;
  }
  const mounts = [...Object.keys(codebank.spec.mounts), 'frontend'];
  if (mounts.some((mount) => path.startsWith(`${mount}/`))) return 'frontend';
  if (DATABASE.some((pattern) => pattern.test(path))) return 'database';
  return 'backend';
}

/** `changes`: per stack, the learner paths that differ between the starter and the answer */
export function layersOf(codebank: LoadedCodebank, problem: ProblemSpec, changes: Record<string, string[]>): Layer[] {
  if (problem.kind === 'sql') return ['database'];
  const found = new Set<Layer>();
  for (const [stack, paths] of Object.entries(changes)) for (const path of paths) found.add(layerOf(codebank, stack, path));
  return ORDER.filter((layer) => found.has(layer));
}

/** The same layers, in any order */
export function sameLayers(a: Layer[] | undefined, b: Layer[]): boolean {
  return Boolean(a) && new Set(a).size === b.length && b.every((layer) => a!.includes(layer));
}
