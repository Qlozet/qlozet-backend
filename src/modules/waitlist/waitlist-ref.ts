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
  /** Accounts made through this link (User.signup_ref), waitlist or not. */
  shopper_accounts: number;
  store_accounts: number;
}

export interface RefAccountCount {
  ref: string;
  type: string;
  count: number;
}

/**
 * Sign-ups per link, most people first. `rows` are every waitlist entry that
 * carries a ref, already marked signed_up / likely_bot; `accounts` are the
 * accounts made through a link, counted per account type.
 */
export function summariseRefs(
  rows: { ref?: string | null; type: string; signed_up: boolean; likely_bot?: boolean; createdAt?: Date | string | null }[],
  accounts: RefAccountCount[] = [],
): RefSummaryRow[] {
  const by = new Map<string, RefSummaryRow>();
  const row = (ref: string) => {
    const s =
      by.get(ref) ??
      {
        ref,
        people: 0,
        customers: 0,
        vendors: 0,
        signed_up: 0,
        likely_bots: 0,
        last_joined: null,
        shopper_accounts: 0,
        store_accounts: 0,
      };
    by.set(ref, s);
    return s;
  };
  for (const a of accounts) {
    if (!a.ref) continue;
    const s = row(a.ref);
    if (a.type === 'vendor') s.store_accounts += a.count;
    else if (a.type === 'customer') s.shopper_accounts += a.count;
  }
  for (const r of rows) {
    if (!r.ref) continue;
    const s = row(r.ref);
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
  const reach = (s: RefSummaryRow) => s.people + s.shopper_accounts + s.store_accounts;
  return [...by.values()].sort((a, b) => reach(b) - reach(a) || a.ref.localeCompare(b.ref));
}
