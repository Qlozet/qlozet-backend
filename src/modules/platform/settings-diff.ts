/**
 * What a platform settings save changed, setting by setting, for the
 * settings history (schema/settings-change.schema.ts).
 *
 * Nested objects are compared leaf by leaf and named by path, so changing
 * the USD token price reads as `token_price.usd.amount: 0.05 → 0.06` (the
 * key the admin console uses) rather than a whole `token_price` blob. Lists
 * (token packs, supported currencies) are compared and recorded whole.
 */
export interface SettingChange {
  key: string;
  from: unknown;
  to: unknown;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v != null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  !(v instanceof Date) &&
  Object.getPrototypeOf(v) === Object.prototype;

// Never recorded: bookkeeping the save writes by itself.
const IGNORED_LEAVES = new Set(['_id', 'last_updated', 'updatedAt', 'createdAt', '__v']);

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function diffValue(path: string, before: unknown, after: unknown, out: SettingChange[]) {
  if (isPlainObject(before) || isPlainObject(after)) {
    const b = isPlainObject(before) ? before : {};
    const a = isPlainObject(after) ? after : {};
    for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (IGNORED_LEAVES.has(key)) continue;
      diffValue(`${path}.${key}`, b[key], a[key], out);
    }
    return;
  }
  if (!same(before, after)) out.push({ key: path, from: before ?? null, to: after ?? null });
}

/**
 * The changes between two copies of the settings, limited to `keys` (the
 * top-level settings the save sent). Plain objects in, e.g. doc.toObject().
 */
export function diffSettings(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: string[],
): SettingChange[] {
  const out: SettingChange[] = [];
  for (const key of keys) {
    if (IGNORED_LEAVES.has(key)) continue;
    diffValue(key, before?.[key], after?.[key], out);
  }
  return out;
}

/** The name shown for whoever made a change. */
export function actorName(user: { full_name?: string; username?: string; email?: string } | undefined): string {
  return (user?.full_name || user?.username || user?.email || 'An admin').trim();
}
