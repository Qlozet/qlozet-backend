// Referral links: an influencer shares www.qlozet.app/waitlist?ref=<code>
// (or /vendor/waitlist?ref=<code>). The landing site, the shop and the vendor
// app send the code with the waitlist forms and with web sign-ups, so the
// admin Waitlist page counts people and accounts per code. No commission yet;
// this only answers "who brings real people?".
//
// Staff save links in the admin page (ReferralLink: name, which waitlist,
// note, pauses). The code rule below is the whole contract; the landing site
// (lib/ref.ts), the shop and vendor apps (lib/ref.ts) and the admin link
// maker apply the same one.

export const REF_PATTERN = /^[a-z0-9][a-z0-9_-]{1,39}$/;

/** "  Amaka " -> "amaka"; anything that isn't a plain code -> null. */
export function normaliseRef(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toLowerCase();
  return REF_PATTERN.test(code) ? code : null;
}

/** A code from a name: "Amaka Okafor!" -> "amaka-okafor". null if too short. */
export function codeFromName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const code = name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[-_]+/, '')
    .slice(0, 40);
  return normaliseRef(code);
}

export interface RefPause {
  from: Date | string;
  to?: Date | string | null;
}

/** Joined while the link was paused, so it doesn't count for the link. */
export function joinedWhilePaused(
  pauses: RefPause[] | undefined,
  at: Date | string | null | undefined,
): boolean {
  if (!pauses?.length || !at) return false;
  const t = new Date(at).getTime();
  return pauses.some(
    (p) => t >= new Date(p.from).getTime() && (p.to == null || t < new Date(p.to).getTime()),
  );
}

export function isPaused(pauses: RefPause[] | undefined): boolean {
  return !!pauses?.some((p) => p.to == null);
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
  /** Joins and accounts that came while the link was paused (not counted). */
  while_paused: number;
}

export interface RefAccount {
  ref: string;
  type: string;
  createdAt?: Date | string | null;
}

export interface RefWaitlistRow {
  ref?: string | null;
  type: string;
  signed_up: boolean;
  likely_bot?: boolean;
  createdAt?: Date | string | null;
}

const emptyRow = (ref: string): RefSummaryRow => ({
  ref,
  people: 0,
  customers: 0,
  vendors: 0,
  signed_up: 0,
  likely_bots: 0,
  last_joined: null,
  shopper_accounts: 0,
  store_accounts: 0,
  while_paused: 0,
});

const later = (a: Date | string | null, b: Date | string | null | undefined) =>
  b && (!a || new Date(b) > new Date(a)) ? b : a;

/**
 * Counts per code. `rows` are waitlist entries that carry a ref (marked
 * signed_up / likely_bot), `accounts` the accounts made through a link,
 * `pauses` each saved link's paused stretches, and `saved` the codes to list
 * even with nothing counted yet. Most reach first.
 */
export function summariseRefs(
  rows: RefWaitlistRow[],
  accounts: RefAccount[] = [],
  pauses: Map<string, RefPause[]> = new Map(),
  saved: string[] = [],
): RefSummaryRow[] {
  const by = new Map<string, RefSummaryRow>();
  const row = (ref: string) => {
    const s = by.get(ref) ?? emptyRow(ref);
    by.set(ref, s);
    return s;
  };
  for (const code of saved) row(code);
  for (const a of accounts) {
    if (!a.ref) continue;
    const s = row(a.ref);
    if (joinedWhilePaused(pauses.get(a.ref), a.createdAt)) {
      s.while_paused++;
      continue;
    }
    if (a.type === 'vendor') s.store_accounts++;
    else if (a.type === 'customer') s.shopper_accounts++;
    s.last_joined = later(s.last_joined, a.createdAt);
  }
  for (const r of rows) {
    if (!r.ref) continue;
    const s = row(r.ref);
    if (r.likely_bot) {
      s.likely_bots++;
      continue;
    }
    if (joinedWhilePaused(pauses.get(r.ref), r.createdAt)) {
      s.while_paused++;
      continue;
    }
    s.people++;
    if (r.type === 'vendor') s.vendors++;
    else s.customers++;
    if (r.signed_up) s.signed_up++;
    s.last_joined = later(s.last_joined, r.createdAt);
  }
  const reach = (s: RefSummaryRow) => s.people + s.shopper_accounts + s.store_accounts;
  return [...by.values()].sort((a, b) => reach(b) - reach(a) || a.ref.localeCompare(b.ref));
}
