type MappingRow = { id: string; name: string };

/** Keep provider order independent of which rows have been mapped. */
export function mappingRows(
  available: readonly MappingRow[],
  savedIds: readonly string[],
): MappingRow[] {
  const rows = new Map(available.map((row) => [row.id, row]));
  // Retain saved options the provider no longer returns, without moving known rows.
  for (const id of savedIds) {
    if (!rows.has(id)) rows.set(id, { id, name: id });
  }
  return [...rows.values()];
}

/** Build the occupied set once per section. Existing assignments stay editable. */
export function availableMappingOptions(mappings: Record<string, string | null> = {}) {
  const occupied = new Set(Object.values(mappings));
  return (options: readonly MappingRow[], current: string) =>
    options.filter(option => option.id === current || !occupied.has(option.id));
}

type MappingGroups = Record<string, Record<string, string | null> | undefined>;
const sorted = (group: Record<string, string | null> = {}) =>
  JSON.stringify(Object.entries(group).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Whether two mappings say the same thing, whatever order their rows were set in. */
export function sameMappings(a: MappingGroups, b: MappingGroups) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((kind) => sorted(a[kind]) === sorted(b[kind]));
}
