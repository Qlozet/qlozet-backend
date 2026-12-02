// Referral links for the waitlist: an influencer shares
// www.qlozet.app/waitlist?ref=<code>, the landing site sends the code with
// the form, and the admin Waitlist page counts sign-ups per code. No
// commission yet; this only answers "who brings real people?".
//
// Codes are free-form (staff make them in the admin page, nothing to
// register), so the rule below is the whole contract. The landing site
// (lib/ref.ts) and the admin link maker apply the same rule.

export const REF_PATTERN = /^[a-z0-9][a-z0-9_-]{1,39}$/;

/** "  Amaka " -> "amaka"; anything that isn't a plain code -> null. */
export function normaliseRef(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toLowerCase();
  return REF_PATTERN.test(code) ? code : null;
}

export interface RefSummaryRow {
  ref: string;
  people: number;
  customers: number;
  vendors: number;
  signed_up: number;
  /** Entries from this link the bot rule dropped from the totals. */
  likely_bots: number;
  last_joined: Date | string | null;
}

/**
 * Sign-ups per link, most people first. `rows` are every waitlist entry that
 * carries a ref, already marked signed_up / likely_bot.
 */
export function summariseRefs(
  rows: { ref?: string | null; type: string; signed_up: boolean; likely_bot?: boolean; createdAt?: Date | string | null }[],
): RefSummaryRow[] {
  const by = new Map<string, RefSummaryRow>();
  for (const r of rows) {
    if (!r.ref) continue;
    const s =
      by.get(r.ref) ??
      { ref: r.ref, people: 0, customers: 0, vendors: 0, signed_up: 0, likely_bots: 0, last_joined: null };
    by.set(r.ref, s);
    if (r.likely_bot) {
      s.likely_bots++;
      continue;
    }
    s.people++;
    if (r.type === 'vendor') s.vendors++;
    else s.customers++;
    if (r.signed_up) s.signed_up++;
    if (r.createdAt && (!s.last_joined || new Date(r.createdAt) > new Date(s.last_joined))) {
      s.last_joined = r.createdAt;
    }
  }
  return [...by.values()].sort((a, b) => b.people - a.people || a.ref.localeCompare(b.ref));
}
