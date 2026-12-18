# Split payments: build plan

Move Qlozet from "collect everything, hold store earnings, pay stores later" to
**split payments**: at the moment a shopper pays, each store's share is sent
to the store's own subaccount and settles to its bank; Qlozet only ever
receives its own commission and the delivery money it spends on couriers.

**Flutterwave is the main provider** (its account is live), **Paystack the
backup** (still in test mode). Both pay stores through their own split.

> Status: **plan, not built.** Written 2026-12-17 after Paystack ruled that even
> the fixed 14-day payout (`business/settlement.ts`) is holding third-party
> funds. That rule comes from the CBN, so it applies to Flutterwave too. If no
> real shop orders have been paid yet, nothing needs migrating; we replace,
> not convert.

---

## 1. What changes, in one table

| Today | After |
|---|---|
| One charge, all money to Qlozet's balance | One charge, split at payment: each store's net to its subaccount, the rest to Qlozet |
| Earnings sit in `wallet.pending_balance`, release after 14 days | Earnings are a statement line, marked settled at payment |
| Store withdraws from wallet (`POST /wallets/withdraw`) | No withdrawals; money arrives in the store's bank on the provider's settlement schedule |
| Penalties / clawbacks taken from pending or balance, else `owed_balance` | Everything a store owes goes to `owed_balance`, taken from its next splits |
| Naira refunds go to the shopper's Qlozet wallet | Refunds go back to the card / bank (refund to source) |
| Shoppers top up a wallet and pay orders and tokens from it | No top-ups. Orders and token packs are paid by card or transfer |
| Paystack first, Flutterwave as plain failover | Flutterwave first, Paystack as failover, **both with the split**. A charge that pays stores is never sent anywhere without its split |

---

## 2. Facts this plan relies on

**Flutterwave API** (main provider; confirm field names against their docs
and in test mode when building):

- `POST /v3/subaccounts` (`account_bank`, `account_number`, `business_name`,
  `split_type`, `split_value`, contact fields) returns a `subaccount_id`;
  `PUT /v3/subaccounts/:id` changes the bank.
- `POST /v3/payments` accepts a `subaccounts: [{ id, transaction_charge_type,
  transaction_charge }]` array, so one charge can pay several stores. With
  `transaction_charge_type: 'flat_subaccount'` the value is the exact naira
  amount the store receives.
- `POST /v3/transactions/:id/refund` (already in `FlutterwaveService.refund`)
  takes an optional amount for partial refunds.

**Paystack API** (backup; checked against Paystack's public OpenAPI spec,
`PaystackOSS/openapi`, since their docs site blocks automated reads):

- `POST /subaccount` needs `business_name`, `settlement_bank` (bank code),
  `account_number`, `percentage_charge`; `PUT /subaccount/:code` updates the
  bank. Responses carry `settlement_schedule` (set by Paystack).
- `POST /transaction/initialize` and `POST /transaction/charge_authorization`
  both accept an inline **`split`** object: `type: "flat" | "percentage"`,
  `subaccounts: [{ subaccount, share }]`, `currency`, `bearer_type:
  "account" | "subaccount" | "all-proportional" | "all"`.
- `POST /refund` takes `transaction` + optional `amount`.
- Direct Debit mandates exist; a possible later tool for recovering debts from
  a store's bank.

**Not stated anywhere public. Ask both providers, and test in test mode:**
1. Split fee, if any.
2. **When a split charge is refunded, is it debited from Qlozet's balance only,
   or shared with the subaccount?** (Section 6 assumes the worst case: Qlozet's
   balance only.)
3. Max subaccounts in one charge.
4. Settlement timing for subaccounts, and whether next-day is possible.

**Current code** (from a full read of `main`, 2026-12-17):

- 1 cart = 1 `Order` = 1 `Transaction` = 1 provider charge for `order.total`
  (`orders.service.ts createOrder :237`, card branch `:753-771`). Stores are
  told apart only by `items[].business` and `shipments[].business`. This suits
  a multi-store split: no order restructuring needed.
- Every naira charge goes through `NairaGatewayService.initialize`
  (`payment/naira-gateway.service.ts:93`), which tries providers in the order
  set by the `naira_processor` setting (Flutterwave only if
  `flutterwave_enabled` and `FLW_SECRET_KEY` are set) and hops on error.
  Flutterwave: `FlutterwaveService.initialize` (`flutterwave.service.ts:63`);
  Paystack: `PaymentService.initializePaystackPayment` (`payment.service.ts:50`).
- Earnings: `BusinessService.recordBusinessEarnings` (`business.service.ts:2765`),
  bespoke balance `recordBespokeBalanceEarnings` (`:2718`), external fabric
  credited to the fabric shop (`:2908-2959`). Shipping is never in earnings.
- Debt: `WalletsService.reconcileBusinessWallet` (`wallets.service.ts:178`)
  already books any shortfall as `owed_balance` and pays owed down first on any
  positive delta. This is the core we keep.
- Naira refunds never reach a card today: `processPartialRefund`
  (`orders.service.ts:5176`), `cancelOrder` (`:3120`), returns
  (`returns.service.ts:512`), disputes (`disputes.service.ts:613`),
  `refundPaymentOnCancelledOrder` (`webhook.service.ts:423`) all credit the
  wallet.
- Store bank link: `PaymentService.createTransferRecipient`
  (`payment.service.ts:252`) via `POST /wallets/payout-account`; selling is
  gated by business status (`orders.validation.ts:36-61`), and approval
  effectively needs a linked bank.

---

## 3. Before the build: what to do while it's being built

- **If no real shop orders are being paid yet:** keep Flutterwave live but
  don't open shop orders to the public until Phase 2 is done. Payments that
  are only Qlozet's own money (token packs, reservation fees) are fine now.
- **If real orders are already being paid:** Qlozet is holding store money
  until this ships. Do Phases 1 and 2 first, and meanwhile pay stores
  promptly so balances stay small.

---

## 4. Phase 1: a subaccount for every store, on Flutterwave and Paystack

**Schema** (`business.schema.ts`): add `flutterwave_subaccount_id`,
`paystack_subaccount_code`, `subaccount_bank` (bank code + last4 both were
created with, to detect drift), `split_ready: boolean` (has a Flutterwave
subaccount, required to sell) and `split_backup_ready: boolean` (also has a
Paystack one).

**Create / update:** in `createTransferRecipient` (or a new
`PayoutAccountService.link`) after the account resolves, set the store up on
both providers from the same verified account:

- Flutterwave: `POST /v3/subaccounts` with the Flutterwave bank code
  (`FlutterwaveService.bankCodeFor` already maps it) and a zero split value
  (we pass the store's amount per charge). Store id in `meta`.
- Paystack: `POST /subaccount` with `percentage_charge: 0`. Works in test mode
  now; live once Paystack activates the account.

Re-linking a bank updates both. If Paystack fails, the store can still sell
(`split_ready`) and a retry cron creates the Paystack one later. The QoreID
bank check (`verification.controller.ts:754`) stays the gate that the account
is in the store's name.

**Backfill:** admin endpoint + script that creates both subaccounts for every
business with `payout_account_number` set. Test and staging first.

**Fix while here:** the admin business edit
(`platform/dto/admin-update-business.dto.ts:109-123`) changed the payout display
fields without changing who is actually paid. Now `updateBusinessProfile`
refuses a changed payout field (same values pass, since the admin drawer sends
them back); bank changes only go through Settings > Payout. Follow-up: make
those fields read-only in the admin console's edit-vendor drawer.

**Built (branch `feat/split-subaccounts`):** `payment/subaccounts.service.ts`
(`syncForBusiness`, hourly `retryFailed`, `syncPending`),
`payment/subaccount-rules.ts`, Flutterwave create/find/delete in
`flutterwave.service.ts`, admin `POST /admin/payments/subaccounts/sync` and
`/:businessId/sync` (payments.edit), split status on the admin vendor wallet
(`payout_account.split`), setting `settlement_mode`. A subaccount remembers
the key mode it was made with (`live:` / `test:`), so moving Paystack from test
to live keys makes new ones automatically.

**Gate:** with `settlement_mode = 'split'`, `assertVendorMaySell` also needs
`split_ready`. The cart shows "This store can't take payments yet" instead of
failing at Pay.

---

## 5. Phase 2: split the charge on Flutterwave

**Settings:** `settlement_mode: 'wallet' | 'split'` (default `'wallet'` until
switched on), `naira_processor` set to Flutterwave first, and
`split_fee_bearer` (default: Qlozet pays the provider's fee out of its side, so
stores get exactly their net).

**`buildSplit(order)`** (new, `payment/split.ts`, pure + unit-tested) returns
provider-neutral shares:

```
for each store in order.items[].business (+ external-fabric shops):
  gross      = sum(item.total_price) for that store  (+ external fabric)
  commission = same rule as recordBusinessEarnings (percent | fixed)
  net        = gross - commission
  recover    = owed reserved for this charge, at most net    (see Phase 3)
  share      = net - recover                                 (in kobo)
Qlozet keeps: order.total - sum(shares) = commissions + delivery + recoveries
```

Each provider turns the shares into its own format:

- Flutterwave: `subaccounts: [{ id, transaction_charge_type:
  'flat_subaccount', transaction_charge: share / 100 }]` on `POST /v3/payments`.
- Paystack (Phase 2b): `split: { type: 'flat', currency: 'NGN', bearer_type,
  subaccounts: [{ subaccount, share }] }`.

Commission math must be **one function** shared by `buildSplit` and
`recordBusinessEarnings`, so the statement always matches what was paid.

**Charges that get a split:**

| Charge | Code | Split |
|---|---|---|
| Order checkout (one or many stores) | `orders.service.ts:753-771` | every store in the cart |
| Bespoke deposit (+ other shop's fabric) | `bespoke.service.ts:1265-1284` | tailor + fabric shop |
| Bespoke balance | `orders.service.ts:3835-3851` | tailor |
| Reservation claim | `fabric-reservation.service.ts:635-650` | fabric shop |
| Reservation fee, token packs | | **no split** (Qlozet's own revenue) |

**On payment** (`handleChargeSuccess` → `recordBusinessEarnings`): earnings
are still written, one row per item as now, but with `settlement: 'split'`,
`released: true`, `released_at = paid_at`, and they **do not** touch
`pending_balance` / `balance`. `releaseFunds` and `scheduleUndatedEarnings`
skip split rows. Save the split the provider actually applied (verify
response) on the transaction for audit.

**Verify checks:** Flutterwave verify already compares amount and currency;
add a check that the split applied. Paystack's `verifyPaystackPayment`
(`payment.service.ts:160`) checks neither, so fix that in Phase 2b.

**Rule:** in split mode a charge that pays stores is never sent to any
provider without its split. Until Phase 2b, `NairaGatewayService` must not
fall back to Paystack for these charges; checkout says "try again shortly".

---

**Built (branch `feat/split-charges`, with 2b):**

- `payment/split.ts` (pure): commission rule shared with the earnings,
  `buildSplitPlan` (per-store net in whole kobo; if shares would leave Qlozet
  less than `feeAllowanceKobo` = 5% + ₦150, every share is trimmed and the
  trimmed part is `held_back`, because Flutterwave sends the WHOLE payment to
  the main account when the flat shares exceed what's left after its fee and
  ₦50 stamp duty), and both provider formats.
- `payment/split.service.ts`: `planFor(tx)` from the order (items, another
  shop's fabric, bespoke balance = tailor only; nothing for top-ups,
  reservation fees, or with split mode off); `readiness` per provider.
- `NairaGatewayService.initialize`: sends the split, only to providers where
  every store has a subaccount; refuses ("X can't take payments right now")
  rather than charge unsplit. Saves `metadata.split` (plan, provider, what was
  sent, `applied: null`).
- `applied` is set when the payment is confirmed: Flutterwave verify (true),
  Paystack verify and webhook (from the `split` Paystack reports back).
- Earnings: `recordBusinessEarnings` / bespoke balance look for a confirmed
  split (`metadata.split.applied: true`). Split rows are `settlement:
  'split'`, released at once, never added to the wallet; a held-back part is a
  normal wallet row released the same day. No confirmed split: the old way.
- Security fix: Paystack verify and the Paystack webhook now refuse a payment
  for less than was asked (`PaymentService.paidEnough`).

## 5b. Phase 2b: Paystack split as the backup

When Paystack activates the live account.

- Paystack format from the same `buildSplit` shares (above).
- `NairaGatewayService.initialize` fails over to Paystack **only if every store
  in the order is `split_backup_ready`**.
- Add amount + split checks to `verifyPaystackPayment` (security fix: today a
  tampered amount would be accepted).
- Optional later: route big orders to Paystack to save fees (its fee is capped
  at ₦2,000; Flutterwave's isn't).

---

## 6. Phase 3: refunds to the card, and recovering what stores owe

**Refund to source.** New `RefundService.refundToSource(order, amount, reason)`
sends the refund back through whichever provider took the payment:

- Flutterwave: `FlutterwaveService.refund(flwId, amount)` (exists). Save the
  Flutterwave transaction id on the transaction at verify.
- Paystack: `POST /refund { transaction: reference, amount }`. Fix the
  reference vs orderId mix-up in `NairaGatewayService.refundCard`
  (`naira-gateway.service.ts:267`) and `partialRefundPaystack`.
- Stripe: existing `refundToStripeCard`.
- Track `total_refunded` per transaction, round to kobo.
- If the refund fails (card closed, too old): hold the case as "refund by bank
  transfer" for admin (shopper gives a bank account), never silently to a
  wallet.

Swap every wallet credit in Section 2's list to `refundToSource`. The customer
cancel fee, partial item rejection, sold-out lines, late penalty increments,
abandon / auto-reject crons, returns and disputes all keep their amounts; only
the destination changes.

**Store side: everything a store owes goes to `owed_balance`.**
`reconcileBusinessWallet` already does this when the balance is 0, which it
always is for split stores. So `reverseBusinessEarnings`, late penalties,
store-fault delivery, fabric charged to the tailor, returns and disputes keep
working unchanged. The tailor's cancellation fee (a positive delta) already pays
owed down first, so a customer cancel nets correctly.

**Recovering it:**

1. **From the next split** (main route). At initialize, reserve
   `min(owed, net)` for that store (`owed_balance -= r; owed_reserved += r`,
   atomic, keyed by transaction). On success, record a `debt_recovery` line;
   on failure or expiry (reconcile cron), give the reservation back. This stops
   two checkouts recovering the same debt twice.
2. **"Pay what you owe"** in the vendor console: a normal charge (no split)
   that pays the debt down.
3. **Limits:** if owed is over a setting (e.g. ₦50,000) or older than N days,
   the store's listings pause until it's paid.

**Money Qlozet owes a store** (rare: a dispute later decided in the store's
favour, after its debt was taken): a positive balance on a split store is paid
out the same day by `NairaGatewayService.payout`, never left sitting.

**Qlozet's float.** If refunds come from Qlozet's balance only, Qlozet's
Flutterwave (and later Paystack) balance must hold enough to cover refunds
before it recovers them. Add an admin balance check + alert.

**Built (branch `feat/split-refunds`):**

- `WalletsService.refundToCard`: Stripe charges as before, then naira charges
  with `metadata.split.applied` (`TransactionService.splitChargesForOrder`),
  oldest first, through `NairaGatewayService.refundCard` (Flutterwave by
  charge id, Paystack by charge reference via the new
  `PaymentService.refundPaystackCharge`; the reference vs orderId bug is
  fixed there and in `paystack.provider.ts`). Each refund is a REFUND row
  `refund_type: 'naira_card'` with `refund_amount_kobo`, so a charge is never
  refunded past what it took.
- What a split card can't take becomes a PENDING REFUND row
  `refund_type: 'bank_transfer'`, never a wallet credit. Admin:
  `GET /admin/payments/refunds`, `PATCH /admin/payments/refunds/:reference/paid`
  (note required), and it shows in the assistant work queue
  (`refunds_to_transfer`). It counts as refunded for the cancelled-order
  reconcile cron, so nobody is paid twice.
- Every card refund path (cancel, partial/item refunds, returns, disputes,
  paid-after-cancel) calls `refundToCard`. Orders carry `split_paid`, so the
  shopper is told the refund went to their card.
- Paid after cancel on a split charge: the stores' shares are booked as owed
  (`chargeBackSplitShares`).
- `DebtRecoveryService`: reserve at initialize (`owed_balance` to the new
  `wallet.owed_reserved`, `applyRecovery` trims the shares), settle on a split
  payment (a `debt_recovery` DEBIT in the store history), release on failure,
  no split, or 24h unpaid (30-minute tidy cron). A late success after release
  takes it again.
- Debt limit: `split_debt_limit` (default ₦50,000, 0 = off); over it, the store
  can't be sold from in split mode. Days-old debt is not checked yet.
- Pay what you owe: any credit to a store wallet (a top-up) settles owed first.
- Float: `GET /admin/payments/refunds/float` reads both provider balances;
  a 3-hourly cron logs an error under ₦100,000 while split mode is on.
- Not built: same-day auto payout of a positive split-store balance (waits for
  live payouts; stores withdraw as today), a float alert beyond the log, and
  the console screens (held refunds, float, "Pay what you owe" button).

---

## 7. Phase 4: shoppers stop topping up

- Remove `POST /wallets/fund` and the wallet branches of checkout
  (`orders.service.ts:529-652`), bespoke accept (`bespoke.service.ts:1206-1261`)
  and pay-balance (`orders.service.ts:3784-3833`). `TopUpReconcileCron` goes.
- **Token packs** are paid directly: `POST /tokens/customer/purchase` starts a
  charge (no split, channel `token_purchase`) for the pack; tokens are
  credited in `handleChargeSuccess`. Today it debits the wallet
  (`token.service.ts:275`), so the apps need a change too.
- Wallet screens in shop and app become "Refunds", showing where each refund
  went.
- Later (separate plan): **Qlozet credit** (promo / goodwill / gift cards):
  closed-loop, can't be withdrawn. When credit pays part of an order, Qlozet
  sends the store's share of that part by transfer, because there is no card
  money to split.

**Built (branch `feat/split-no-topups`), backend only; the apps still need their side:**

- Token packs by card: `POST /token/customer/checkout` and
  `POST /token/vendor/checkout` `{ pack_id }` start a charge of their own
  (channel `token_purchase`, no wallet, no order, so never split) and return
  `authorization_url` + `reference`. After paying, the app calls
  `GET /token/checkout/:reference` (only the buyer can), which confirms with
  the provider and gives the tokens. The webhook (`handleChargeSuccess`), the
  generic `POST /webhook/verify/:reference` and the 10-minute reconcile cron
  give them too; `metadata.tokens_credited` makes it once only.
  `POST /token/*/purchase` (from the wallet) still works for existing balances.
- Shopper top-ups are refused in split mode (`WalletsService.fundWallet`);
  stores can still top up, which pays what they owe.
- `GET /wallets/refunds` (shoppers): each refund with `destination`
  `card | wallet | bank_transfer` and `status` (`refunded`,
  `waiting_for_transfer`), for the "Refunds" screen.
- Kept for now: paying an order from an existing wallet balance (it stays
  spendable credit). In split mode those orders' store earnings still go the
  wallet way (held, then paid out), so this is the Qlozet-credit question in
  the "Later" bullet below.
- `npm run check:boot` (after `npm run build`) starts the whole app against
  an in-memory Mongo, to catch a provider Nest can't resolve before a deploy
  does (2026-12-17: a missing `FloatService` export took production down).

---

## 8. Phase 5: clean up and paperwork

- Vendor console: wallet page → **Earnings statement** (sale, commission,
  recoveries, paid to bank, date) + "You owe ₦X" with Pay now. Remove Withdraw.
  Payout account page → "Where you get paid".
- Admin: vendor wallet view shows statement + owed; float alert.
- Remove for split stores: `releaseFunds`, `scheduleUndatedEarnings`,
  `requestWithdrawal`, `settlement.ts` 14-day date, settings `payout_cycle`,
  `minimum_payout`, `payout_delay_days`, `auto_release_days`,
  `tailored_order_upfront_percent`. Keep `DISPUTE_WINDOW_DAYS`.
- **Vendor agreement** new version + **Terms** (landing): "paid after each
  sale through our payment provider; refunds, penalties and fees are taken from
  future sales; Qlozet may pause listings while money is owed". All vendors
  re-accept.
- Update the mobile-handoff guides, feature sheet and the go-live reset
  runbook (new fields: subaccount ids, `owed_reserved`, `settlement`).

**Built so far (branch `feat/split-statement`):**

- `GET /wallets/statement?from&to` (vendor owner / operations / data analyst)
  and `GET /admin/businesses/:id/statement`: sales with gross, commission,
  earned and `paid_via` (bank at the sale / wallet / pending), money taken
  back, debt recovered, payouts and top-ups, newest first; period totals;
  `owed { amount, being_recovered, limit }`; `settlement_mode` so the console
  knows which page to show. Pure builder: `business/earnings-statement.ts`.
- Admin vendor wallet also returns `owed_reserved`.
- Vendor agreement draft for split payments:
  `business/agreements/vendor-agreement-split-draft.ts`, clauses 7 to 10 and
  16 rewritten. NOT in force: it goes live (versioned with that day's date)
  when split mode is switched on, after a lawyer reads it.
- Kept on purpose: `releaseFunds`, `scheduleUndatedEarnings`, withdrawals and
  the 14-day date. Split mode still has wallet earnings (the held-back part a
  split can't carry, orders paid from an existing wallet balance), and these
  pay them. Remove only once those are paid by transfer instead.

---

## 9. Later

- **Payluk escrow** for bespoke balances, made-to-order and big orders from new
  stores, once Payluk confirms in writing which licensed bank holds funds.
- **International cards** work through Flutterwave and Paystack in naira.
  Stripe stays off (`stripe_enabled`) until Connect for US/UK stores or a
  licensed cross-border partner.
- **Ask Flutterwave for a fee cap** once volume grows.

---

## 10. Testing (test mode on both providers, before switching on)

1. Subaccount create / update with test bank details, on both providers.
2. One-store and five-store carts: shares land as expected; Qlozet keeps
   commission + delivery; fee bearer correct.
3. **Refund a split charge and look at both balances**, on each provider.
   Answers question 2 even before the providers reply.
4. Debt: penalty → owed → next sale's share is smaller → statement shows it;
   concurrent checkouts don't double-recover.
5. Failover: Flutterwave forced down → Paystack charge carries the split; a
   store without a Paystack subaccount → "try again shortly", never unsplit.
6. Amount tampering: verify rejects a charge whose amount or split differs.
7. Unit tests: `buildSplit` (percent / fixed commission, external fabric,
   recovery caps, rounding to kobo, both provider formats), refund routing,
   reservation release.

---

## 11. Decisions for the owner

1. **Who pays the provider's fee:** Qlozet (recommended; stores get exactly
   their net, and the fee is about 1 to 2% against a 10% commission), the
   store, or shared.
2. **Debt limit** before listings pause (suggest ₦50,000 or 14 days).
3. **Refund that can't go back to the card:** bank transfer by admin
   (recommended) or Qlozet credit if the shopper chooses it.
