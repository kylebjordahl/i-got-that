import type { Bindings } from '../env.js';

/** The serving Worker version's id, or 'unknown' where the binding is absent (local dev, tests). */
export function versionId(env: Pick<Bindings, 'CF_VERSION_METADATA'>): string {
  return env.CF_VERSION_METADATA?.id || 'unknown';
}
