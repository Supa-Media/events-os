import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * Giving Platform (F-6, Phase 1) — the development team's donor CRM.
 *
 * The event `donations` table (schema/ticketing.ts) is per-EVENT giving, shipped
 * with M5.1. This domain is the standing, chapter-and-central-aware DONOR
 * database the giving PRD (docs/plans/giving-platform.md §1) replaces Givebutter
 * + Monday.com with: a `donors` record per person/org that has ever given, and a
 * `gifts` history row per dollar-amount received from any source.
 *
 * Design invariants (mirroring the finance layer + `giving.ts`'s house pattern):
 *  - Money is ALWAYS integer cents (`amountCents`, `lifetimeCents`); never a
 *    float dollar value.
 *  - Counters are DENORMALIZED and bumped on write, clamped ≥ 0 (see
 *    `bumpGivingRollup` in `giving.ts` for the same pattern) — rows are NEVER
 *    counted at read time (Convex has no count operator).
 *  - `scope` is a real chapter id, or the `"central"` sentinel this repo always
 *    uses instead of null (same union as `FinanceScope` / `seatAssignments.scope`).
 *  - `gifts` is the giving HISTORY (a source record, like a reimbursement
 *    request); `transactions` stays the ONLY actuals ledger (PRD §7, B1). Event
 *    `donations` dual-write a linked `gifts` row on settle (`donationId` set) —
 *    the event flow + its rollups are untouched, the CRM just gains the history.
 */

/** How a donor relationship is classified (individual vs institutional). */
export const DONOR_KINDS = [
  "individual",
  "church",
  "business",
  "foundation",
] as const;

/**
 * A donor's lifecycle status, DERIVED from `lastGiftAt` on every gift write
 * (the 90-day lapse rule from the AJ donor system, PRD §1):
 *  - `prospect` — no gifts yet (`giftCount === 0`);
 *  - `active`   — a gift within the last 90 days;
 *  - `lapsed`   — has given, but not in the last 90 days (the reactivation queue).
 * A time-based cron that lapses `active` donors as the window passes is a
 * fast-follow (see the TODO in `givingPlatform.ts`), not part of P1.
 */
export const DONOR_STATUSES = ["prospect", "active", "lapsed"] as const;

/** Where a donor record originated (provenance, for the CRM audit trail). */
export const DONOR_SOURCES = [
  "givebutter-import",
  "event-donation",
  "manual",
  "map",
] as const;

/** The "source" of a single gift — how the money arrived (the UI labels this
 *  field "Source"; `stripe` displays as "Chapter OS", our own rails). Broader
 *  than the event `donations` method set (card/cash/other) because both the
 *  backfilled history AND external gifts (direct transfers, expensive purchases
 *  made on behalf of the org) span every channel the development team has ever
 *  taken money through. Order: the original set first, then the appended sources
 *  — never renumber, callers persist these literals.
 *
 *  The legacy `imported` literal (Givebutter-history rows imported before the
 *  merged "Source" field existed) was relabeled onto `givebutter`/`other` by
 *  migration 0031 and dropped from this union once 0031 had run in prod — see
 *  `migrations/0031_gift_method_sources.ts`. New gifts never wrote it even
 *  while it was still in the union. */
export const GIFT_METHODS = [
  "stripe",
  "cash",
  "check",
  "wire",
  "in_kind",
  // Appended sources (widened for the merged "Source" field — territories P4).
  "zelle",
  "venmo",
  "givebutter",
  "other",
  // Gifts ledger: Cash App is a distinct P2P rail the giving desk takes money
  // through (the owner's Zelle/Cash App gifts) — genuinely absent above, so
  // appended here (never renumber; callers persist these literals). "Paid on
  // behalf of the org" gifts (an expensive purchase made for the org that
  // counts toward the giver's statement) are already covered by `in_kind` — no
  // new literal for that case.
  "cash_app",
] as const;

/**
 * Gifts ledger AUDIT — the "breadcrumb trail" (owner request #4b) of every
 * human change to a gift: who did it, when, and a compact field-level summary.
 * A new immutable row per create / edit / donor-reassign / scope-move, read
 * newest-first on the gift detail via `by_gift`. This is the giving desk's
 * cleanup accountability record, deliberately separate from the money rollups
 * (which stay exact via `lib/givingDonors.ts`); the audit never affects a
 * counter, it only narrates. System-written gifts (event dual-write, Stripe
 * recurring cycle, CSV/canonical import) do NOT write audit rows — the trail is
 * for HUMAN desk edits, not machine writes, so it stays legible during cleanup.
 */
export const GIFT_AUDIT_ACTIONS = [
  "created",
  "edited",
  "reassignedDonor",
  "movedScope",
  // Gifts ledger integrity tools (owner feedback #1/#2):
  //  - `deleted`        — the gift row is GONE, so this breadcrumb carries a
  //    self-contained SNAPSHOT of it (donor name, amount, date, book, source)
  //    in `changes`, plus the required "why" in `note`. Read at the BOOK level
  //    (`by_scope`) — a deleted gift has no detail screen to reach `by_gift`.
  //  - `split`          — written on the ORIGINAL gift right before it's
  //    replaced by its per-part children (snapshot + child book/amount refs).
  //  - `createdBySplit` — written on EACH child gift, referencing the original.
  "deleted",
  "split",
  "createdBySplit",
] as const;

/** A donor's `scope`: the chapter that stewards the relationship, or central.
 *  EXPORTED because it is the giving domain's one scope vocabulary — every
 *  table here uses it, and `schema/givingActivity.ts` imports it rather than
 *  re-declaring the union (give-redesign-v3 C2 widened the wall's `scope` to
 *  match `gifts.scope` so a central gift can appear on the wall, D7; two copies
 *  of "chapter or central" would be two things to keep in step). */
export const givingScope = v.union(v.id("chapters"), v.literal("central"));

/**
 * A donor's optional MAILING ADDRESS — for postal outreach (year-end letters,
 * thank-you cards, tax statements). Every field is optional so a partial
 * address (just a city/state, or a country only) is a legal record; the whole
 * object is optional on the donor. Populated by manual edit (`upsertDonor`) and
 * by the canonical import when an export row carries an address (donor creation
 * + fill-if-blank on match — never overwrites an address already on file).
 */
export const donorAddressValidator = v.object({
  line1: v.optional(v.string()),
  line2: v.optional(v.string()),
  city: v.optional(v.string()),
  state: v.optional(v.string()),
  postalCode: v.optional(v.string()),
  country: v.optional(v.string()),
});

/**
 * A recurring pledge's lifecycle, tracking the Stripe subscription behind it
 * (PRD §2):
 *  - `incomplete` — created, awaiting the donor's first successful checkout;
 *  - `active`     — the subscription is live and paying (counts toward backers
 *                   at/above `BACKER_UNIT_CENTS`);
 *  - `past_due`   — a cycle's payment failed; Stripe Smart Retries is dunning;
 *  - `canceled`   — the subscription ended (donor canceled, or Stripe gave up).
 *  - `paused`     — owner feedback #5a: a MANUAL, local hold. A paused pledge
 *                   does NOT count toward `backerCount` (the derived count only
 *                   sums `active` pledges, so `paused` is excluded for free) but
 *                   STAYS in the backers list (history preserved). Appended last
 *                   (never renumber — callers persist these literals). See
 *                   `givingPledges.setPledgeStatus` for the Stripe interaction.
 */
export const PLEDGE_STATUSES = [
  "incomplete",
  "active",
  "past_due",
  "canceled",
  "paused",
] as const;

/**
 * Where a pledge came from:
 *  - `stripe`   — a real recurring subscription on OUR rails (Stripe Billing);
 *  - `imported` — a Givebutter recurrence that CANNOT be ported (its card lives
 *                 in Givebutter's Stripe, PRD §2). Tracked as a pledge-shaped
 *                 row awaiting the donor's personal re-signup on our rails.
 */
export const PLEDGE_ORIGINS = ["stripe", "imported"] as const;

/**
 * A donor — any person or org that has ever given, stewarded by one scope.
 * Denormalized rollups (`lifetimeCents` / `giftCount` / `firstGiftAt` /
 * `lastGiftAt`) are maintained on every gift write and clamped ≥ 0; `status` is
 * recomputed from them. `userId` links the donor to a member account when they
 * are also on the roster.
 */
export const donors = defineTable({
  scope: givingScope,
  kind: v.union(...DONOR_KINDS.map((k) => v.literal(k))),
  name: v.string(),
  email: v.optional(v.string()), // normalized lowercase (the dedup key)
  phone: v.optional(v.string()),
  // Optional mailing address for postal outreach (see `donorAddressValidator`).
  // Set by manual edit or the canonical import (fill-if-blank on match).
  address: v.optional(donorAddressValidator),
  status: v.union(...DONOR_STATUSES.map((s) => v.literal(s))),
  // Relationship owner (AJ's "owners") — a roster person, not an auth user.
  ownerPersonId: v.optional(v.id("people")),
  notes: v.optional(v.string()),
  source: v.optional(v.union(...DONOR_SOURCES.map((s) => v.literal(s)))),
  // Linked member account, when the donor is also on the roster.
  userId: v.optional(v.id("users")),
  // Territories P5: the chapter `people` row this donor 1:1-links to. Set by
  // `lib/givingDonors.ts#linkDonorToPerson` on create/edit for a CHAPTER-scope
  // donor only — a `"central"` donor has no chapter roster to link into and
  // stays permanently unset (central donors are CRM-only). Powers the People
  // tab's "Givers" overlay (`givingPlatform.giverMarks`) without leaking money
  // fields into the roster payload itself.
  personId: v.optional(v.id("people")),
  // Denormalized rollups (bumped on gift write, clamped ≥ 0).
  lifetimeCents: v.number(),
  giftCount: v.number(),
  lastGiftAt: v.optional(v.number()),
  firstGiftAt: v.optional(v.number()),
  createdAt: v.number(),
  // Cross-chapter IDENTITY layer (donor-identity, 2026-07): the `donorIdentities`
  // row that represents this scope-partitioned donor's UNDERLYING PERSON across
  // books. ADDITIVE — this row's own per-scope rollups (`lifetimeCents`/
  // `giftCount`) are NEVER changed by the identity layer; the identity only
  // GROUPS rows and keeps its OWN aggregate. Attached-or-created on every donor
  // write (`matchOrCreateDonor`, `upsertDonor`) and kept in sync when a gift
  // lands/leaves or the donor is edited (`lib/donorIdentity.ts`). Optional
  // because it's populated lazily on write + by `donorIdentityBackfill.ts` for
  // pre-existing rows. Grouping key is normalized email (primary), else phone,
  // else exact normalized name — the same person-across-books rule
  // `listOrgDonorsByIdentity` reads at query time, now persisted.
  identityId: v.optional(v.id("donorIdentities")),
})
  .index("by_scope", ["scope"])
  .index("by_scope_and_status", ["scope", "status"])
  // The "top donors" ordering the relationship workflow needs on day one.
  .index("by_scope_and_lifetime", ["scope", "lifetimeCents"])
  // Scoped dedup on match-or-create (email is the primary key, name the fallback).
  .index("by_scope_and_email", ["scope", "email"])
  .index("by_scope_and_name", ["scope", "name"])
  // Cross-scope email lookup (member linking, future dedup surfaces).
  .index("by_email", ["email"])
  // Phone fallback for `linkDonorToPerson`'s people-roster match (territories
  // P5) — a scoped exact-phone lookup alongside the email/name indexes above.
  .index("by_scope_and_phone", ["scope", "phone"])
  // Cross-chapter identity layer: every scope row that belongs to one underlying
  // person, for the identity's aggregate recompute + the drill-in per-book list.
  .index("by_identity", ["identityId"])
  // The roster link, indexed. Added 2026-07-31 for the people export, whose
  // giving columns need "the donor row for THIS person" once per exported row.
  // Without it the only options were a per-page bounded scan of the whole
  // chapter's donors (what `givingPlatform.ts#giverMarks` does — and which
  // silently drops giving data for donors past its cap) or an unbounded
  // `.collect()`. `personId` is optional, so rows without a link simply sort
  // together at the head of the index and are never visited by an equality
  // lookup on a real id.
  .index("by_person", ["personId"]);

/**
 * A cross-chapter donor IDENTITY (donor-identity, 2026-07) — the ONE underlying
 * person behind the scope-partitioned `donors` rows. The giving book is
 * per-`(scope, person)` (a giver to central AND New York is two `donors` rows,
 * on purpose, so chapters keep their donors separate). This layer sits OVER
 * those rows: a donor who gives to everyone shows up as one identity carrying
 * the `scopes` they're part of, WITHOUT collapsing the underlying rows or
 * touching their per-scope money rollups.
 *
 * Grouping key (`key`, the `by_key` dedup index): normalized email (primary),
 * else exact phone, else exact normalized name — the person-across-books rule
 * `givingPlatform.listOrgDonorsByIdentity` computes at read time, now PERSISTED
 * and maintained on write. (That read-time query keys `personId` first, but a
 * `personId` is a per-chapter roster row that can never be shared across two
 * scope-partitioned donors, so email is what actually groups cross-book — and
 * is the donors table's own documented "primary key". `personId` stays a
 * linking signal, not the stored identity key.)
 *
 * Denormalized aggregates (`lifetimeCents`/`giftCount`/`lastGiftAt`) are the
 * SUM/MAX across the identity's `donors` rows, RECOMPUTED from those rows on
 * every relevant write (never a blind bump — one donor per scope makes the
 * recompute a small bounded read, so it can't drift). `scopes` is the distinct
 * set of books this identity's rows belong to — the "field for what chapters"
 * a giver is part of / has given to. An identity with no remaining rows is
 * garbage-collected (this layer is additive scaffolding, safe to delete — never
 * money data).
 */
export const donorIdentities = defineTable({
  // The grouping key: "e:<normalized email>" | "p:<trimmed phone>" |
  // "n:<normalized name>" (see `lib/donorIdentity.ts#donorIdentityKey`).
  key: v.string(),
  // Normalized-lowercase email — present iff the key is email-derived (the
  // primary/stable key). Kept for display + `by_email` lookup.
  email: v.optional(v.string()),
  // Display name (from the strongest-lifetime attached donor row).
  name: v.string(),
  phone: v.optional(v.string()),
  // Aggregates across the identity's `donors` rows (recomputed, never blind-bumped).
  lifetimeCents: v.number(),
  giftCount: v.number(),
  lastGiftAt: v.optional(v.number()),
  // The books this identity is part of / has given to — the distinct set of its
  // donor rows' scopes. This is the cross-chapter "what chapters" field.
  scopes: v.array(givingScope),
  createdAt: v.number(),
})
  // Dedup + attach lookup: at most one identity per grouping key.
  .index("by_key", ["key"])
  // Email lookup (display / future cross-surface reconciliation).
  .index("by_email", ["email"])
  // "Biggest underlying donors" ordering for the identity-grouped org view.
  .index("by_lifetime", ["lifetimeCents"]);

/**
 * One gift — a single dollar-amount received, ever, from any source. The unit
 * of giving history. `donationId` links back to the event `donations` row a
 * gift was dual-written from (the migration + settle-time write use it for
 * idempotency); `externalRef` is the Givebutter transaction id, the dedup key
 * that makes CSV import safely re-runnable; `sponsorshipId` (F-6 P4) links a
 * payment to its `sponsorships` agreement — see `sponsorships.ts#recordSponsorshipGift`.
 */
export const gifts = defineTable({
  donorId: v.id("donors"),
  scope: givingScope,
  amountCents: v.number(), // int > 0
  currency: v.string(), // "usd"
  receivedAt: v.number(),
  method: v.union(...GIFT_METHODS.map((m) => v.literal(m))),
  // Set when the gift came through an event page (dual-write from `donations`).
  eventId: v.optional(v.id("events")),
  donationId: v.optional(v.id("donations")), // link to the event donation row
  externalRef: v.optional(v.string()), // Givebutter txn id (import dedup key)
  /**
   * How much of `amountCents` the donor added so the processor's cut wouldn't
   * come out of what they typed — "cover the fees", ticked at checkout.
   *
   * THE INVARIANT: this is a NOTE ON the gift, already INSIDE `amountCents`,
   * and nothing adds it to or subtracts it from any total. `amountCents` is the
   * whole charge — what actually left the donor's account — and is what every
   * giving report counts. A donor who typed $300, ticked the box and was
   * charged $302.42 gave $302.42.
   *
   * IT USED TO BE THE OTHER WAY ROUND, and that was wrong (#732). The original
   * reasoning was that keeping the coverage outside `amountCents` made total
   * giving comparable year-on-year as adoption of the feature grew. But the
   * comparability it bought was fictional: the donor really did give the larger
   * amount, the org really did bank it, and booking the smaller figure
   * understated contribution revenue by exactly the amount the donor was most
   * deliberate about. It also made the donor's own receipt disagree with the
   * ledger — Charisma's $309.27 charge reported as a $300 gift, with no
   * document anywhere stating the difference. The fee is an expense of the org;
   * the gift is the gross. Migration `0072` folded the historical rows in.
   *
   * WHY KEEP THE FIGURE AT ALL, then? Because "they covered the fee" is worth
   * knowing — the thank-you copy says so, the donor's receipt breaks it out,
   * and it measures whether offering the option is working. It answers a
   * question about intent, never one about how much money there is.
   *
   * THE FEE IS NOT SPLIT AND NOT DERIVED FROM THIS. This is what the donor
   * agreed to add, computed by `grossUpCents` from the schedule at checkout
   * time for THE RAIL THEY PICKED (`givingDonations.startGiveDonationCheckout`).
   * It is a prediction of the fee, not a measurement of it. Where Stripe states
   * the actual fee, the actual always wins (`sales.feeCents`,
   * `processorFeeEntries` — both documented as never-derived), and if the two
   * differ the difference is simply the org's, in whichever direction. Nothing
   * reconciles one against the other.
   *
   * Absent/0 = the donor didn't cover, which is every historical row.
   */
  feeCoverageCents: v.optional(v.number()),
  /**
   * WHICH RULE THIS ROW WAS WRITTEN UNDER: `true` means `feeCoverageCents` is
   * already inside `amountCents` — the rule above, and the only rule going
   * forward. Absent means the row predates it and holds the pre-coverage
   * figure.
   *
   * IT EXISTS BECAUSE FOLDING IS NOT IDEMPOTENT. `amountCents +=
   * feeCoverageCents` run twice overstates a gift by its coverage, permanently
   * and silently, and NOTHING in a row's own values distinguishes a folded row
   * from an unfolded one. The migration ledger stops a second RUN; this stops
   * the two cases the ledger cannot see — a re-run against a partially
   * migrated table, and a gift that settles in the window between the deploy
   * and the migration (written by the new code, already gross, and one fold
   * away from being wrong).
   *
   * Set by `recordGiftForDonor` on every covered gift it writes, and by
   * migration `0072` on every row it corrects, so the two populations are
   * indistinguishable AFTERWARDS — which is the point. Only ever written
   * alongside a `feeCoverageCents`; an uncovered gift has neither and needs
   * neither, since a coverage of zero folds to nothing.
   */
  feeCoverageInAmount: v.optional(v.boolean()),
  // F-6 P4: set when this payment is against a sponsorship agreement.
  sponsorshipId: v.optional(v.id("sponsorships")),
  note: v.optional(v.string()),
  recordedBy: v.optional(v.id("users")), // manual/backfill entries
  // P2 recurring: set for a gift written from a Stripe subscription billing
  // cycle (`invoice.paid`). `stripeInvoiceId` is the cycle's idempotency key —
  // one gift per invoice, safe on webhook redelivery.
  pledgeId: v.optional(v.id("pledges")),
  stripeInvoiceId: v.optional(v.string()),
  // Territories launch pot (docs/plans/giving-territories.md §D3): `true` iff
  // this gift's amount is currently counted inside its territory's
  // `launchFundCents` pot — stamped by `recordGiftForDonor` when the gift lands
  // on a chapter whose territory is still `prospect`/`raising` (100% pre-launch
  // accrual). The flag makes reversal EXACT: `removeGiftRow` un-bumps the pot
  // only for a flagged gift, and only while the territory hasn't launched (the
  // freeze — a post-launch delete leaves the flag on the deleted row's history
  // but never un-bumps a frozen pot). Absent/`false` = never counted.
  countedInLaunchFund: v.optional(v.boolean()),
  // Territories P4 (gift sources/editing/receipts): file/image proof on a gift
  // — especially external gifts (direct transfers, purchases made on behalf of
  // the org that count toward the giver's statement). A BOUNDED array (≤ 10,
  // enforced at the mutations, NOT the validator) that mirrors the house
  // `receiptStorageId` pattern on `reimbursementLineItems`/`transactions`.
  receiptStorageIds: v.optional(v.array(v.id("_storage"))),
  // Set the first time a gift is edited in place (`editGiftRow`) — the audit
  // stamp for a manual correction. A SYSTEM-WRITTEN gift (`isSystemWrittenGift`
  // — a Stripe cycle, an event donation, a sponsorship payment, OR a matched
  // bank credit) can only ever have its note/receipts touched, never its money
  // fields. `editedAt` is stamped iff something ACTUALLY changed (a no-op
  // resubmit writes nothing), so an edit stamp exists iff an audit row does.
  editedAt: v.optional(v.number()),
  editedBy: v.optional(v.id("users")),
  // Territories P7 (bank-credit gift matching, docs/plans/giving-territories.md
  // §D10): set when this gift was CONFIRMED from a direct bank-credit candidate
  // (`givingCandidates.confirmExternalGift`) — the evidence link back to the
  // `transactions` row the money actually landed in. Evidence only: `gifts`
  // stays giving HISTORY, `transactions` stays the only actuals ledger (no
  // double-count — the linked transaction is never itself re-summed as a
  // gift). Absent for every other gift (manual entry, CSV import, event
  // dual-write, recurring cycle). `by_transaction` is both the display link
  // AND the candidate query's "already confirmed" exclusion +
  // `confirmExternalGift`'s idempotency check (at most one gift per
  // transaction).
  transactionId: v.optional(v.id("transactions")),
  createdAt: v.number(),
})
  .index("by_donor", ["donorId"])
  .index("by_scope", ["scope"])
  // The dashboard's last-30-days window (bounded range read, never a full
  // scan) — AND a scope- or chapter-scoped giving digest's period. Without the
  // scoped form a quiet chapter's rule walked the GLOBAL range and periodically
  // tripped its read cap on other books' gifts, mailing a "this digest was cut
  // short" that was true about the scan and false about that chapter's giving.
  // A rule that cries wolf teaches people to ignore it.
  .index("by_scope_and_received", ["scope", "receivedAt"])
  .index("by_externalRef", ["externalRef"])
  // "Every gift that ARRIVED between these two instants", across every book —
  // an `"all"`-scope giving digest's period. `by_scope_and_received` can't serve
  // it: an all-books rule would have to fan out per chapter and merge the
  // ranges by hand.
  //
  // This replaced `by_created` / `by_scope_and_created`, which ranged the same
  // read on `createdAt` and made a digest report when rows were WRITTEN rather
  // than when money ARRIVED — an import of last year's giving landed in "this
  // week" and multiplied the headline by 35. Both are gone rather than left
  // deprecated: the digest window was their only reader.
  .index("by_received", ["receivedAt"])
  // Gifts manually attached to an event (the fundraiser attribution feature) —
  // powers the per-event gift list + `externalGiftsCents` recompute. Only
  // attached gifts have `eventId`; unattached rows are never in this index.
  .index("by_event", ["eventId"])
  .index("by_donation", ["donationId"])
  .index("by_pledge", ["pledgeId"])
  // One gift per billing cycle — the `invoice.paid` idempotency lookup.
  .index("by_stripeInvoice", ["stripeInvoiceId"])
  .index("by_sponsorship", ["sponsorshipId"])
  // Territories P7: the evidence link's reverse lookup — "is this transaction
  // already a confirmed gift" (candidate exclusion + confirm idempotency).
  .index("by_transaction", ["transactionId"]);

/**
 * A gift the donor has authorised and the bank has not yet moved — an ACH debit
 * in flight.
 *
 * ── WHY THIS TABLE EXISTS AT ALL ───────────────────────────────────────────
 * A `gifts` row means "this money has arrived", full stop. That is the property
 * the whole finance layer leans on: `reconciliation.ts#computeBookBalances`
 * sums `gifts.amountCents` straight into book value, and the org's book-vs-bank
 * gap closed to exactly $0.00 on that basis. So an ACH debit that will not
 * clear for three to five business days CANNOT be a gift row, and nothing here
 * changes that.
 *
 * But before this table there was no row of ANY kind. Stripe enabled ACH on
 * 2026-08-09; `http.ts` takes `checkout.session.completed` with an unsettled
 * `payment_status`, logs a line, mails the donor "it's on its way", and writes
 * nothing. The donor comms path (`givingComms.ts`) works only because it
 * re-reads the Checkout Session from Stripe over REST — which a Convex query
 * inside a digest transaction cannot do. The giving digest therefore could not
 * see in-flight money at all, and the owner asked for it:
 *
 *   "We should add ACH giving into the mix, just with a caveat of how much of
 *    the total is ach and it will take some days to clear/process"
 *
 * ── WHY NOT EXTEND SOMETHING ───────────────────────────────────────────────
 * Three existing tables were considered and all three are the wrong shape:
 *
 *  • `donations` (schema/ticketing.ts) has a real `pending` status, but it
 *    REQUIRES `eventId` + `chapterId`, so it cannot hold a `/give` gift (which
 *    may be scoped `central` and has no event) — and its pending rows are
 *    written at CHECKOUT-START, so most of them are abandoned card checkouts
 *    Stripe has not expired yet, not money in flight. Counting them would
 *    report giving that nobody ever authorised.
 *  • `ticketOrders` has the same checkout-start problem, and its giving is one
 *    optional `donationCents` field on a row that is mostly ticket revenue.
 *  • `givingActivity` has a genuine `pending`/`settledAt` lifecycle, but it is
 *    the OPT-IN PUBLIC WALL: no row is written unless the giver ticked "show me"
 *    AND typed a name or message, its `scope` cannot be `central`, and it is
 *    deliberately PII-free. It is an echo of giving, not a record of it.
 *
 * ── WRITTEN AT THE ONE INSTANT WE KNOW THE MONEY IS REAL-BUT-NOT-HERE ──────
 * Exactly one writer MUTATION: `givingPending.recordPendingGift`, with two
 * callers. The primary is the `checkout.session.completed`-but-unsettled
 * branch of the Stripe webhook — later than checkout-start (so an abandoned
 * checkout never appears) and earlier than settlement (so there is still
 * something to report). The second is the balance snapshot's backfill
 * (`reconciliation.ts#snapshotBalances`), which re-lists Stripe's recent
 * complete-but-unpaid sessions with a `processing` payment intent and replays
 * them through the same mutation — because a `completed` event delivers ONCE,
 * and any gift authorised while this table's writer wasn't deployed yet
 * (2026-08-09 → 2026-08-10, the owner's $309.27) or while the webhook was
 * down would otherwise be invisible forever. Idempotent either way: the
 * mutation refuses on any existing row and on an already-settled gift. Resolved — DELETED — by
 * `givingPending.resolvePendingGift` from both `settleCheckoutSession` and
 * `cancelCheckoutSession`, so a debit that clears and a debit the bank refuses
 * both leave nothing behind.
 *
 * ── WHY A FAILED DEBIT IS MARKED AND A CLEARED ONE IS DELETED ─────────────
 * "A row means money is in flight" is a property the WRITER has to keep, and
 * two cuts of this file failed to keep it — both times because a resolved row
 * left NO KEY BEHIND, and Stripe promises neither once-only nor ordered
 * delivery (an event snapshot is frozen at creation, so a `completed` retry
 * still reads `payment_status: "unpaid"` days later).
 *
 * A CLEARED debit needs no row, because the gift it became is the key: the
 * writer checks `gifts.by_externalRef` for `give:<session>` and refuses. A
 * FAILED one has no such key — the bank refused it, so no gift exists and none
 * ever will — and deleting the row left literally nothing to say "we have seen
 * this session", so a Dashboard "Resend" re-created a phantom for money that
 * had already been refused.
 *
 * So a failed debit keeps its row, flipped to `status: "failed"`, and the row
 * IS the key: the writer's `by_session` lookup refuses on any existing row
 * whatever its status, and the digest counts only `in_flight`. The tombstone is
 * cleaned up by the same 21-day sweep that removes stranded rows
 * (`givingPending.MAX_PENDING_AGE_MS`) — long past Stripe's ~3 days of retries.
 *
 * The asymmetry is therefore not an inconsistency: each side keeps whichever
 * key survives it. See `givingPending.ts`.
 *
 * DELETED RATHER THAN STATUS-FLIPPED, deliberately. A `status: "settled"` row
 * would be a second, weaker copy of a `gifts` row — a thing to keep in sync, to
 * accidentally sum, and to explain forever. The gift IS the settled record.
 * The cost is that this table carries no history, which is correct: it is a
 * queue, and the ledger is the history.
 *
 * ── THE LINK FIELDS ARE NOT DECORATION ─────────────────────────────────────
 * `eventId` / `donationId` / `pledgeId` / `sponsorshipId` mirror `gifts`
 * exactly so `lib/giftLabels.ts#giftType` classifies a pending gift by the SAME
 * precedence a settled one gets. That is what lets the digest's "By giving
 * type" cut include pending money and still sum to its own headline.
 *
 * Money is integer cents and `amountCents` is the INTENDED gift — the fee
 * coverage a donor added on top is not giving, matching `gifts.amountCents` /
 * `gifts.feeCoverageCents`.
 */
export const pendingGifts = defineTable({
  /** Stripe Checkout Session id — the idempotency key. Stripe delivers at
   *  least once, so both the writer and the resolver key on this. */
  sessionId: v.string(),
  /**
   * `in_flight` — authorised, not yet moved by the bank. The ONLY status the
   * digest counts.
   * `failed` — the bank refused it (or the session died). A TOMBSTONE, kept
   * solely so a redelivered `checkout.session.completed` can be recognised and
   * refused; see the module doc. Swept with everything else at 21 days.
   *
   * An explicit sentinel rather than a nullable `failedAt`, so every read says
   * which state it means out loud and a missing field can never read as "live".
   */
  status: v.union(v.literal("in_flight"), v.literal("failed")),
  scope: givingScope,
  /** What the donor MEANT to give, fee coverage excluded — `gifts.amountCents`'
   *  definition, so a pending figure and the gift it becomes are comparable. */
  amountCents: v.number(), // int > 0
  /**
   * The session's whole `amount_total` — what Stripe is actually holding in its
   * pending balance while the debit clears: gift + fee coverage, and for a
   * ticket order's add-on gift the tickets too. A DIFFERENT basis from
   * `amountCents` on purpose: the digest reports what was GIVEN, but the
   * reconciliation nets what is IN TRANSIT, and using the gift figure there
   * would leave a fee-coverage-sized "unaccounted for" sliver on every covered
   * ACH gift. Optional because rows written before 2026-08-11 predate it;
   * readers fall back to `amountCents`.
   */
  chargeTotalCents: v.optional(v.number()),
  currency: v.string(), // "usd"
  /**
   * When the donor AUTHORISED the debit — the instant Stripe told us the
   * session completed unsettled.
   *
   * This is the pending row's answer to `gifts.receivedAt`, and the digest
   * windows on it. There is no arrival date to use: by definition the money has
   * not arrived. Submission is the only date that exists, it is the date the
   * donor thinks of as "when I gave" (it is the timestamp on the "your gift is
   * on its way" email they already have), and — unlike `receivedAt` — it can
   * never be backdated, so a pending row cannot land behind a digest watermark.
   */
  submittedAt: v.number(),
  /** The giver's name as the checkout captured it. Denormalized because a
   *  `/give` donor row can be renamed or merged and a pending row is read once,
   *  days later, in an email. PUBLIC-FORM INPUT — every reader must escape it. */
  donorName: v.string(),
  /** The `/give` donor this will be booked against on settle. Absent for an
   *  event-page donation, which creates its donor only when the money lands. */
  donorId: v.optional(v.id("donors")),
  // ── Classification, mirroring `gifts` so `giftType` agrees ────────────────
  eventId: v.optional(v.id("events")),
  donationId: v.optional(v.id("donations")),
  pledgeId: v.optional(v.id("pledges")),
  sponsorshipId: v.optional(v.id("sponsorships")),
  createdAt: v.number(),
})
  // The webhook's idempotent write + its resolve. At most one row per session.
  .index("by_session", ["sessionId"])
  // "Everything authorised between these two instants", across every book — an
  // `"all"`-scope digest's pending window. Mirrors `gifts.by_received`.
  .index("by_submitted", ["submittedAt"])
  // The scoped form, for a chapter-scoped rule. Mirrors
  // `gifts.by_scope_and_received`, and for the same reason: without it a quiet
  // chapter's rule would walk every other book's in-flight money.
  .index("by_scope_and_submitted", ["scope", "submittedAt"])
  // One agreement's in-flight bank debits (partner portal). Without this, the
  // portal's "money still clearing" sum has to scan the newest N rows of a
  // table shared by EVERY giving rail and filter — so a busy window could push
  // a sponsor's own debit past the scan and undercount what is in flight, which
  // gates the double-pay guard in `sponsorPortal.preparePayment`. A sparse
  // index on the optional field: rows without a `sponsorshipId` simply never
  // match a lookup by one.
  .index("by_sponsorship", ["sponsorshipId"]);

/**
 * One audit breadcrumb for a HUMAN gift change (owner request #4b — "a
 * breadcrumb trail of me showing I updated this"). Written by the giving-desk
 * mutations (`addGift`, `editGift`, `reassignGiftDonor`, `moveGiftScope`) after
 * the money write succeeds, so a row exists iff the change committed. Read
 * bounded newest-first via `by_gift` on the gift detail. `changes` is a compact
 * field-level diff (each `{field, from, to}` already stringified for display —
 * "$50.00" → "$80.00", "New York" → "central"); `note` is the actor's optional
 * "why". Immutable: rows are never patched or deleted (a gift's whole audit
 * outlives an edit; only `removeGift`/`mergeDonors`, which delete gifts, orphan
 * them, and an orphaned trail is harmless — it's never read without its gift).
 */
export const giftAudit = defineTable({
  giftId: v.id("gifts"),
  // The gift's scope at the time of the change (the "book" it was in) — kept
  // for a possible future scope-filtered audit read; the primary read is by_gift.
  scope: givingScope,
  actorUserId: v.id("users"),
  at: v.number(),
  action: v.union(...GIFT_AUDIT_ACTIONS.map((a) => v.literal(a))),
  // Compact, display-ready field-level change summary. Empty/absent for a bare
  // "created" row. Values are pre-formatted strings (money, dates, labels).
  changes: v.optional(
    v.array(
      v.object({
        field: v.string(),
        from: v.optional(v.string()),
        to: v.optional(v.string()),
      }),
    ),
  ),
  note: v.optional(v.string()), // the actor's optional "why"
})
  .index("by_gift", ["giftId"])
  // Book-level trail: a `deleted` breadcrumb outlives its (now-gone) gift, so
  // it can only be surfaced by scope, newest-first. Also lets the ledger show a
  // book's recent human changes without walking every gift.
  .index("by_scope_and_at", ["scope", "at"]);

/**
 * Donor field AUDIT (owner feedback #4) — the donor-record counterpart to
 * `giftAudit`. One immutable breadcrumb per HUMAN change to a donor's identity
 * fields (name / email / phone) OR its person link, written after the write
 * commits. `changes` is a compact display-ready field-level diff (same shape as
 * `giftAudit.changes`); `note` is the actor's optional "why". Read bounded
 * newest-first via `by_donor` on the donor detail. System writes (import,
 * event/Stripe dual-write, match-or-create) do NOT narrate — the trail is for
 * desk edits, like `giftAudit`.
 */
export const DONOR_AUDIT_ACTIONS = [
  "edited",
  "linkedPerson",
  "unlinkedPerson",
] as const;

export const donorAudit = defineTable({
  donorId: v.id("donors"),
  scope: givingScope,
  actorUserId: v.id("users"),
  at: v.number(),
  action: v.union(...DONOR_AUDIT_ACTIONS.map((a) => v.literal(a))),
  changes: v.optional(
    v.array(
      v.object({
        field: v.string(),
        from: v.optional(v.string()),
        to: v.optional(v.string()),
      }),
    ),
  ),
  note: v.optional(v.string()),
}).index("by_donor", ["donorId"]);

/**
 * Pledge lifecycle HISTORY (owner feedback #5d) — one immutable event per
 * status transition (manual AND system/billing) and per manual field edit
 * (`startedAt`, delete), so a backer's paused / resumed / card-failed / canceled
 * timeline is legible. `actorUserId` is set for a human desk action and ABSENT
 * for a system/billing transition (Stripe webhook, invoice cycle) — the read
 * renders "System" when it's absent. `from`/`to` are display-ready strings.
 * Read bounded newest-first via `by_pledge` on the backer detail.
 */
export const PLEDGE_EVENT_KINDS = [
  "created",
  "status",
  "startedAt",
  "amount",
  "deleted",
] as const;

export const pledgeEvents = defineTable({
  pledgeId: v.id("pledges"),
  scope: givingScope,
  at: v.number(),
  // Absent = a system/billing transition (Stripe webhook / invoice cycle).
  actorUserId: v.optional(v.id("users")),
  kind: v.union(...PLEDGE_EVENT_KINDS.map((k) => v.literal(k))),
  from: v.optional(v.string()),
  to: v.optional(v.string()),
  note: v.optional(v.string()),
}).index("by_pledge", ["pledgeId"]);

/**
 * Territories P7 (bank-credit gift matching, §D10) — a development-team
 * decision that a candidate bank-credit transaction is NOT a gift (an
 * unrecognized deposit, a refund the heuristic missed, a provider payout the
 * description didn't match) and should stop surfacing in
 * `candidateExternalGifts`. Deliberately NOT a soft-delete flag on
 * `transactions` itself — the transaction row is the actuals ledger and stays
 * untouched; this is a tiny side-table recording ONE human decision (mirrors
 * `personalRepayments`' single-purpose link-table shape). `by_transaction`
 * powers both the exclusion lookup and `dismissGiftCandidate`'s idempotency
 * (at most one dismissal per transaction — a second dismiss no-ops rather
 * than piling up rows).
 */
export const dismissedGiftCandidates = defineTable({
  transactionId: v.id("transactions"),
  dismissedBy: v.id("users"),
  dismissedAt: v.number(),
}).index("by_transaction", ["transactionId"]);

/**
 * A Givebutter donation that has been RECLASSIFIED out of the gifts ledger —
 * the tombstone that stops the live sync putting it back.
 *
 * ── THE PROBLEM THIS SOLVES ─────────────────────────────────────────────────
 * `givebutterSync.ts#applyGivebutterDonations` decides whether a donation is
 * already recorded by looking up its transaction id in `gifts.by_externalRef`.
 * That works perfectly while the answer to "is this money in the books?" and
 * "is there a gift row for it?" are the same question. They stop being the same
 * question the moment a donation is correctly recorded as something OTHER than
 * a gift.
 *
 * Pop The Balloon's Venmo collection is exactly that case: one $820 Givebutter
 * payment that was really 41 ticket sales collected by hand and forwarded as a
 * lump. Reclassifying it means removing the gift row — and the next sync run
 * would then miss on `by_externalRef`, conclude the donation is new, and insert
 * it again. The $820 would be in the books twice: once as tickets, once as a
 * resurrected gift.
 *
 * That is not hypothetical. It is the same shape of bug as the 2026-07 CSV
 * backfill collision (`gb:txn:<Reference Number>` vs the API's own 16-character
 * id), which took a day to unpick and cost $665 of duplicate giving. A dedup
 * key that stops matching is the failure mode this integration keeps having, so
 * this table gives the reclassified case its OWN durable key rather than
 * leaning on the absence of a row.
 *
 * ── WHY A TOMBSTONE AND NOT A NEUTRALISED GIFT ──────────────────────────────
 * The alternative was keeping the gift row and zeroing it. `assertPositiveGiftCents`
 * refuses zero, and rightly — but the deeper objection is that any surviving
 * gift row keeps asserting that this donor gave this money, which is the very
 * claim being retracted. A tombstone says the true thing: the TRANSACTION was
 * seen and deliberately recorded elsewhere.
 *
 * ── HOW THE SYNC USES IT ────────────────────────────────────────────────────
 * `applyGivebutterDonations` checks `by_externalRef` here immediately after the
 * `gifts` dedup and before it match-or-creates a donor, so a converted donation
 * neither inserts a gift nor manufactures a donor row. It is counted and logged
 * as `converted`, NOT surfaced as a sync warning — unlike a legacy collision,
 * which asks an operator to go and retire stale rows, this is a settled,
 * permanent state and a page-level warning about it would never clear.
 *
 * `externalRef` is the Givebutter TRANSACTION id — the same id space
 * `gifts.externalRef` uses on sync-written rows — and `by_externalRef` is both
 * the sync's lookup and the writing migration's idempotency check (at most one
 * tombstone per transaction).
 */
export const givebutterConvertedDonations = defineTable({
  /** The Givebutter transaction id, as the API reports it. */
  externalRef: v.string(),
  /** What the donation was worth, so a suppression can be sanity-checked
   *  against what the sync is presenting rather than trusted blindly. */
  amountCents: v.number(),
  /** The book the money stayed on — it never leaves, only changes layer. */
  scope: givingScope,
  /** The event it was attributed to, when it was. */
  eventId: v.optional(v.id("events")),
  /** Where the money lives NOW, in a form a human can go and look up — e.g.
   *  `ticketOrders.externalRef=ptb:venmo:2025-11-30`. */
  convertedTo: v.string(),
  /** Why, in a sentence. This row is the only durable record of the judgement
   *  once the one-time migration module is deleted. */
  reason: v.string(),
  convertedAt: v.number(),
  convertedBy: v.optional(v.id("users")),
}).index("by_externalRef", ["externalRef"]);

/**
 * A gift that was BOOKED and then PULLED BACK OUT — the tombstone for money
 * that ran backwards.
 *
 * The case this exists for is the ACH late return. A bank debit settles, the
 * gift is recorded, the donor is thanked, the amount is in the donor's lifetime
 * total and the scope rollup and possibly a territory's launch pot — and then,
 * up to 60 calendar days later, the account holder's bank takes it back.
 * Stripe reports that as `charge.dispute.created`. Money that already posted to
 * the books is gone, and nothing in this codebase could previously say so.
 *
 * ── WHY A ROW AND NOT JUST A DELETE ─────────────────────────────────────────
 * `removeGiftRow` is the correct reversal mechanism — it is the only thing that
 * un-winds `lifetimeCents`, `giftCount`, the donor's status, the scope rollup,
 * the cross-chapter identity totals and the launch pot in one consistent move —
 * but it DELETES, and a deleted row explains nothing. Six months on, "this
 * donor's lifetime total went down by $500 in September" needs an answer, and
 * the answer has to outlive the row it is about. Same principle the 2026-08
 * settlement reversal worked on (that one-off has since been removed): the
 * audit trail of a money-path event is worth more than a tidy table.
 *
 * `giftAudit` could not do this job — its `actorUserId` is required and it is
 * documented as narrating HUMAN desk edits only. A bank return has no actor.
 *
 * ── IT IS ALSO THE UNDO ─────────────────────────────────────────────────────
 * The snapshot fields are not decoration. A dispute can close as `won`, which
 * means the money comes back, which means the reversal must itself be reversed
 * — and by then the gift row is gone. Everything needed to re-record it is
 * here, which is why the shape mirrors `recordGiftForDonor`'s arguments rather
 * than being a free-text summary.
 *
 * ── IDEMPOTENCY LIVES HERE, NOT ON THE EVENT ID ─────────────────────────────
 * `by_dispute` is the load-bearing guard. Keying on the Stripe *event* id would
 * only survive a redelivery of the same event; keying on the *dispute* id
 * survives that AND a second event about the same dispute AND a replay after a
 * failed attempt, because the dispute is the thing that happened.
 */
export const GIFT_REVERSAL_STATUSES = ["reversed", "restored"] as const;

export const giftReversals = defineTable({
  // ── The snapshot: everything `recordGiftForDonor` would need to put it back.
  donorId: v.id("donors"),
  scope: givingScope,
  amountCents: v.number(),
  currency: v.string(),
  receivedAt: v.number(),
  method: v.union(...GIFT_METHODS.map((m) => v.literal(m))),
  /** `give:<stripe checkout session id>` for a `/give` gift — also the
   *  `givingActivity.by_refKey` key, so the wall entry can be found again. */
  externalRef: v.optional(v.string()),
  note: v.optional(v.string()),
  /** Whether the reversed gift was counted into its territory's launch pot, so
   *  a restore can hand `recordGiftForDonor` the same starting conditions. */
  countedInLaunchFund: v.optional(v.boolean()),

  // ── Why, straight off Stripe's Dispute object. Never paraphrased: this is
  // the evidence, and a reason we do not recognise must still be recorded.
  stripeDisputeId: v.string(),
  stripeChargeId: v.optional(v.string()),
  stripePaymentIntentId: v.optional(v.string()),
  /** `insufficient_funds` / `incorrect_account_details` / `bank_cannot_process`
   *  for a bank return; `debit_not_authorized` and others for a donor-initiated
   *  dispute. Stored raw. */
  disputeReason: v.optional(v.string()),
  /** What Stripe says was disputed. Recorded even when it differs from the
   *  gift — a mismatch is a fact worth keeping, not a reason to guess. */
  disputedAmountCents: v.optional(v.number()),

  status: v.union(...GIFT_REVERSAL_STATUSES.map((s) => v.literal(s))),
  reversedAt: v.number(),
  restoredAt: v.optional(v.number()),
  /** The NEW gift row a restore created — the old id is gone forever. */
  restoredGiftId: v.optional(v.id("gifts")),
})
  // The idempotency guard, and the "has this dispute already been handled?"
  // lookup for both the reverse and the restore side.
  .index("by_dispute", ["stripeDisputeId"])
  // "Why did this donor's lifetime total drop?" — read on the donor detail.
  .index("by_donor", ["donorId"])
  // Book-level: what got pulled back out of this book, newest first.
  .index("by_scope_and_reversedAt", ["scope", "reversedAt"]);

/**
 * Per-scope denormalized aggregates for the giving dashboard — one row per
 * scope, so the dashboard reads O(1) instead of scanning `donors`/`gifts`
 * (Convex has no count operator; the guidelines forbid counting at read time).
 * Every counter is bumped on the same writes that touch `donors`/`gifts` and
 * clamped ≥ 0. Per-status counts reflect status AT LAST WRITE — the time-based
 * lapse cron (a fast-follow) is what will keep `lapsedCount` truthful as the
 * 90-day window passes without a write.
 */
export const givingScopeRollups = defineTable({
  scope: givingScope,
  lifetimeCents: v.number(),
  giftCount: v.number(),
  donorCount: v.number(),
  activeCount: v.number(),
  lapsedCount: v.number(),
  prospectCount: v.number(),
  updatedAt: v.number(),
}).index("by_scope", ["scope"]);

/**
 * A recurring pledge (PRD §2) — a donor's standing monthly commitment to a
 * city, backed by a Stripe subscription (or an imported Givebutter recurrence
 * awaiting re-signup). A donor with an `active` pledge at/above
 * `BACKER_UNIT_CENTS` is a BACKER — what the affordability tiers count.
 *
 * `gifts` is still the giving HISTORY: each paid billing cycle (`invoice.paid`)
 * writes one `gifts` row with `pledgeId` set, so recurring giving shows up in
 * the CRM exactly like every other gift. This row is the SUBSCRIPTION state,
 * not the money history.
 *
 * Money is integer cents; `amountCents` is the monthly pledge (≥ 2000 = $20
 * floor, enforced at the write path). Stripe ids are optional because an
 * `incomplete` pledge has no subscription yet, and an `imported` pledge never
 * gets one until the donor re-signs up on our rails.
 */
export const pledges = defineTable({
  donorId: v.id("donors"),
  // The city this pledge backs: a live chapter, or `"central"`. Under
  // Territories a pledge ALWAYS scopes to a real chapter — a prospect
  // territory's shadow chapter is a real (inactive) `chapters` row, so there's
  // no separate prospect-city scoping concept. (Pre-Territories, prospect-city
  // pledges scoped `"central"` + a now-retired `cityCampaignId` field;
  // migration 0029 re-scoped every one of those rows onto its chapter.)
  scope: givingScope,
  // The monthly pledge, in integer cents. The floor is $5
  // (`givingPledges.PLEDGE_FLOOR_CENTS`), enforced at the write path — NOT the
  // $20 this comment claimed until 2026-08-14, which had been stale since the
  // floor was lowered on the owner's request. A pledge at or above
  // `BACKER_UNIT_CENTS` ($50) is what makes its donor a BACKER; below that they
  // are a recurring giver who simply isn't counted (see
  // `recomputeChapterBackerCount`).
  amountCents: v.number(),
  status: v.union(...PLEDGE_STATUSES.map((s) => v.literal(s))),
  origin: v.union(...PLEDGE_ORIGINS.map((o) => v.literal(o))),
  // Present once a Stripe subscription is created/linked (absent while
  // `incomplete`, and for `imported` rows that never got one).
  stripeCustomerId: v.optional(v.string()),
  stripeSubscriptionId: v.optional(v.string()),
  externalRef: v.optional(v.string()), // Givebutter recurrence id (import dedup)
  /**
   * When the backer finished checkout paying by BANK DEBIT (ACH), whose first
   * month takes days to clear. The pledge stays `incomplete` and out of the
   * backer count until `invoice.paid`, but this stamp lets the public city page
   * show them as "clearing" and gates the one "your bank payment is on its
   * way" email (`givingPledges.markPledgeBankPending`). Never cleared: the
   * status says whether it is still clearing.
   */
  bankPendingAt: v.optional(v.number()),
  startedAt: v.optional(v.number()), // when the subscription first went active
  canceledAt: v.optional(v.number()),
  currentPeriodEnd: v.optional(v.number()), // synced from the subscription
  /**
   * The instant this pledge was ANNOUNCED as a new backer — the one-time claim
   * stamp behind the backer's welcome email and the team's "someone just became
   * a backer" notification (`givingPledges.claimBackerAnnouncement`).
   *
   * ── IT IS A CLAIM, WHICH IS WHY IT ISN'T `startedAt` ──────────────────────
   * Two events can each be the moment a pledge becomes real — the checkout
   * completing and the first invoice being paid — and Stripe does not order
   * them. Both call the claim; the transaction that finds this field absent
   * wins it and schedules the mail, and the other finds it set and schedules
   * nothing. One welcome per backer, whichever event lands first, with no
   * cross-action coordination to get wrong.
   *
   * ── AND IT IS THE AXIS THE DIGESTS RANGE ON ──────────────────────────────
   * `startedAt` is the honest "backing since" date and is deliberately
   * BACKDATABLE — the desk corrects it (`givingPledges.setPledgeStartedAt`),
   * and an import writes whatever the old platform said. A digest window on a
   * backdatable key can have rows inserted behind a watermark it has already
   * passed, and a correction landing INSIDE an open window would announce a
   * backer twice. This field is stamped by system code at `now`, exactly once,
   * and is never edited — the same discipline `pendingGifts.submittedAt` earns
   * its window with. See `givingNotificationDigests.collectWindowBackers`.
   *
   * Absent on every pledge written before this shipped, and on every IMPORTED
   * pledge — an import must not mail a hundred welcomes, and a backer the org
   * has had for two years is not news. Absent therefore means exactly "never
   * announced", and no backfill will change that.
   */
  announcedAt: v.optional(v.number()),
  /**
   * The instant this pledge's holder was sent the ONE-SHOT CATCH-UP thank-you
   * (`backerCatchUpBackfill.ts`) — the email they never got because they became
   * a backer before there was one.
   *
   * ── WHY THIS IS NOT `announcedAt` ─────────────────────────────────────────
   * It would be the obvious field to reuse and it would be a bug. `announcedAt`
   * is the axis the daily and weekly digests range over
   * (`givingNotificationDigests.collectWindowBackers`), so stamping it `now` on
   * two hundred existing backers would tell the development team the org had
   * signed two hundred new backers this week. Every one of those people signed
   * up months ago.
   *
   * Keeping them apart also keeps `announcedAt`'s meaning honest: absent still
   * means "never announced as new", which is exactly what a backer from 2024
   * is. The catch-up is a different event and gets a different stamp.
   *
   * Set once, by the sweep, and never read by anything but the sweep's own
   * claim — so a second run mails nobody twice.
   */
  catchUpSentAt: v.optional(v.number()),
  createdAt: v.number(),
})
  .index("by_donor", ["donorId"])
  // The admin list + the derived backer-count recompute (active pledges per
  // scope) both read this.
  .index("by_scope_and_status", ["scope", "status"])
  // Webhook resolution: an invoice/subscription event → its pledge.
  .index("by_stripe_subscription", ["stripeSubscriptionId"])
  // The digest windows over NEW BACKERS: `by_announced` for an `"all"` rule,
  // the compound for a scoped one — the same pair, for the same reason, that
  // `gifts` and `pendingGifts` carry (a quiet chapter's rule must not walk
  // every other book's rows).
  .index("by_announced", ["announcedAt"])
  .index("by_scope_and_announced", ["scope", "announcedAt"]);
