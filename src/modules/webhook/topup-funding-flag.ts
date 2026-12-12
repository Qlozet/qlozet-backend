/**
 * Every path that credits a wallet top-up has set metadata.funding_credited
 * since the wallet's verify endpoint started using it (31 Oct 2026). Older
 * paid top-ups were credited without it, so they must never be re-credited.
 */
export const FUNDING_FLAG_SINCE = new Date('2026-11-01T00:00:00Z');
