/** One editable environment-variable row in a machine's SSH setup dialog. */
export interface EnvRow {
  id: number;
  key: string;
  value: string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isValidEnvName = (name: string) => ENV_NAME.test(name);
const isReservedEnvName = (name: string) => name === "THEL" || name.startsWith("THEL_");

/** Converts a saved environment map into editable rows, sorted by name. */
export function envToRows(env: Record<string, string> | undefined, startId = 1): EnvRow[] {
  return Object.entries(env ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value], i) => ({ id: startId + i, key, value }));
}

/** Validates editable rows and converts them into a map for the backend.
 * Completely blank rows (empty name and value) are ignored. */
export function rowsToEnv(rows: EnvRow[]): { env: Record<string, string>; error: string | null } {
  const seen = new Set<string>();
  const entries: [string, string][] = [];
  for (const row of rows) {
    const key = row.key.trim();
    if (!key && !row.value) continue;
    if (!key) return { env: {}, error: "Give each variable a name." };
    if (!isValidEnvName(key)) {
      return {
        env: {},
        error: "A variable's name has letters, digits and _, and does not start with a digit.",
      };
    }
    if (isReservedEnvName(key)) {
      return { env: {}, error: "THEL and THEL_* are reserved for thel." };
    }
    if (row.value.includes("\0")) {
      return { env: {}, error: `${key}'s value cannot contain a NUL character.` };
    }
    if (seen.has(key)) {
      return { env: {}, error: `${key} is already in the list.` };
    }
    seen.add(key);
    entries.push([key, row.value]);
  }
  return { env: Object.fromEntries(entries), error: null };
}
