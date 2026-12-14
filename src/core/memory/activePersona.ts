import { ACTIVE_PERSONA_KEY, type AppSettingsStore } from './appSettings';
import type { Persona, PersonaStore } from './personaStore';

export interface ActivePersonaDeps {
  personas: PersonaStore;
  settings: AppSettingsStore;
}

/**
 * Single read entry point for "which persona is active".
 *
 * Three paths:
 *  1. The record exists and its persona is still there → return it, no write.
 *  2. The record exists but the persona is gone (a database was replaced or a
 *     persona deleted) → ensure the default persona exists and rewrite the
 *     record to it.
 *  3. No record at all → ensure the default persona exists and write the record.
 *
 * Only paths 2 and 3 write. The default persona's concrete id lives inside
 * PersonaStore.ensureDefault(), so this resolver never names it.
 */
export async function resolveActivePersona(deps: ActivePersonaDeps): Promise<Persona> {
  const stored = await deps.settings.get(ACTIVE_PERSONA_KEY);
  if (stored) {
    const found = await deps.personas.get(stored);
    if (found) return found;
  }
  const fallback = await deps.personas.ensureDefault();
  await deps.settings.set(ACTIVE_PERSONA_KEY, fallback.id);
  return fallback;
}
