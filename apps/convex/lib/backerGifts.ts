/**
 * The backer thank-you gift — who gets a code, and when. The table and its
 * reasons are in `schema/backerGifts.ts`; the desk's screen and the email are
 * in `backerGifts.ts`.
 *
 * ── WHEN SOMEBODY EARNS ONE ────────────────────────────────────────────────
 * On their FIRST PAID MONTH at or above the backer unit, not at checkout. A
 * pledge goes `active` on `checkout.session.completed`, which for a card is the
 * same moment the money moves but for a slower method can come first — and a
 * code is a free item, so it waits for money (owner, 2026-11-29: "people
 * aren't considered backers until their first payment right? so first
 * payment"). `givingPledges.recordPledgeInvoice` calls
 * `giveGiftForFirstPaidMonth` on its first-cycle branch.
 *
 * Everyone who was ALREADY a backer, and anyone who arrived while the pool was
 * empty, is "waiting": `listWaitingBackers` finds them and the desk hands their
 * codes out in one deliberate press (`backerGifts.giveCodesToWaitingBackers`).
 * That press is never automatic, because it mails people.
 */
import { BACKER_UNIT_CENTS } from "@events-os/shared";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { normalizePortalEmail } from "./backerAccess";

/** Below this many unassigned codes, the desk is told to make more. */
export const GIFT_POOL_LOW_WATER = 10;
/**
 * How long the live path holds the separate gift email. The welcome email,
 * scheduled in the same moment, carries the code when it's ready and claims
 * it; the gift email then finds it already sent and stays quiet. It only goes
 * out when the welcome left before the code existed (checkout ahead of the
 * first payment).
 */
export const GIFT_EMAIL_GRACE_MS = 5 * 60_000;
/** Bound on the desk-facing scans (pool size, waiting backers). */
const SCAN_LIMIT = 1000;

export {
  MAX_IMPORT_CODES,
  parseGiftCodeLines,
  type GiftCodeLine,
} from "@events-os/shared";

/**
 * Where to send a backer's code: the donor's own email, else the email of the
 * roster person the donor is linked to (`donors.personId`), else that person's
 * sign-in account email. A donor entered by hand often has no email of its
 * own while the linked person does, and they shouldn't be stuck for it.
 */
export async function backerEmailFor(
  ctx: QueryCtx,
  donor: Doc<"donors">,
): Promise<string | null> {
  if (donor.email) return normalizePortalEmail(donor.email);
  if (!donor.personId) return null;
  const person = await ctx.db.get(donor.personId);
  if (person?.email) return normalizePortalEmail(person.email);
  if (person?.userId) {
    const user = await ctx.db.get(person.userId);
    if (user?.email) return normalizePortalEmail(user.email);
  }
  return null;
}

/** The code this person already holds, if any. */
export async function giftCodeForEmail(
  ctx: QueryCtx,
  email: string,
): Promise<Doc<"backerGiftCodes"> | null> {
  const normalized = normalizePortalEmail(email);
  if (!normalized) return null;
  return await ctx.db
    .query("backerGiftCodes")
    .withIndex("by_assignedEmail", (q) => q.eq("assignedEmail", normalized))
    .first();
}

/**
 * Hand this person a code from the pool — or return the one they already
 * have. `null` when the pool is empty: they stay "waiting" and the desk's
 * next press reaches them.
 *
 * A FRESH assignment schedules the gift email in the same transaction, so a
 * rollback takes the email with it. Mutations are serializable, so two
 * backers arriving together can't take the same code, and one person can't be
 * given two.
 */
export async function assignBackerGift(
  ctx: MutationCtx,
  args: { email: string; donorId: Id<"donors"> },
  opts: { emailDelayMs?: number } = {},
): Promise<{ codeId: Id<"backerGiftCodes">; fresh: boolean } | null> {
  const email = normalizePortalEmail(args.email);
  if (!email) return null;
  const existing = await giftCodeForEmail(ctx, email);
  if (existing) return { codeId: existing._id, fresh: false };

  const next = await ctx.db
    .query("backerGiftCodes")
    .withIndex("by_assignedAt", (q) => q.eq("assignedAt", undefined))
    .first();
  if (!next) return null;

  await ctx.db.patch(next._id, {
    assignedAt: Date.now(),
    assignedEmail: email,
    assignedDonorId: args.donorId,
  });
  await ctx.scheduler.runAfter(
    opts.emailDelayMs ?? 0,
    internal.backerGifts.sendBackerGiftEmail,
    { codeId: next._id },
  );
  return { codeId: next._id, fresh: true };
}

/** The live path: a backer's first paid month. A no-op below the backer
 *  unit (a $10/month giver is a giver, not a backer) and for a donor with no
 *  address to send the code to. */
export async function giveGiftForFirstPaidMonth(
  ctx: MutationCtx,
  pledge: Doc<"pledges">,
): Promise<void> {
  if (pledge.amountCents < BACKER_UNIT_CENTS) return;
  const donor = await ctx.db.get(pledge.donorId);
  if (!donor) return;
  const email = await backerEmailFor(ctx, donor);
  if (!email) return;
  await assignBackerGift(
    ctx,
    { email, donorId: donor._id },
    { emailDelayMs: GIFT_EMAIL_GRACE_MS },
  );
}

/** The store link backers are sent to, or null while the desk hasn't set it. */
export async function getGiftShopUrl(ctx: QueryCtx): Promise<string | null> {
  const row = await ctx.db.query("backerGiftSettings").first();
  return row?.shopUrl ?? null;
}

export interface WaitingBacker {
  email: string;
  donorId: Id<"donors">;
  name: string;
}

/** A current backer the desk can't give a code to yet, and why. */
export interface BlockedBacker {
  donorId: Id<"donors">;
  name: string;
  /** `no_email`: nowhere to send it — add one on their donor page.
   *  `unpaid`: their first month hasn't been paid yet; it goes out then. */
  reason: "no_email" | "unpaid";
}

/**
 * Every current backer without a code, split into the ones the desk can give
 * one to now (`waiting`) and the ones it can't yet (`blocked`, with the
 * reason) — so the screen accounts for every backer instead of quietly
 * leaving some out.
 *
 * A current backer: an ACTIVE pledge at or above the backer unit. Waiting also
 * needs an email (`backerEmailFor`: the donor's, or its linked person's) and — for a Stripe pledge — at least one paid month on
 * the ledger (the same "first payment" rule as the live path; an imported
 * pledge was paid somewhere else and counts as it stands). One row per person:
 * keyed on email, or on the donor when there is no email.
 */
export async function listBackersWithoutGift(
  ctx: QueryCtx,
): Promise<{ waiting: WaitingBacker[]; blocked: BlockedBacker[] }> {
  const chapters = await ctx.db.query("chapters").take(SCAN_LIMIT);
  const scopes: (Id<"chapters"> | "central")[] = [
    "central",
    ...chapters.map((c) => c._id),
  ];

  // One row per person: keyed on email, or on the donor when there is none.
  const waiting = new Map<string, WaitingBacker>();
  const blocked = new Map<string, BlockedBacker>();
  for (const scope of scopes) {
    const pledges = await ctx.db
      .query("pledges")
      .withIndex("by_scope_and_status", (q) =>
        q.eq("scope", scope).eq("status", "active"),
      )
      .take(SCAN_LIMIT);
    for (const pledge of pledges) {
      if (pledge.amountCents < BACKER_UNIT_CENTS) continue;
      const donor = await ctx.db.get(pledge.donorId);
      if (!donor) continue;
      const email = (await backerEmailFor(ctx, donor)) ?? "";
      if (!email) {
        blocked.set(`donor:${donor._id}`, {
          donorId: donor._id,
          name: donor.name,
          reason: "no_email",
        });
        continue;
      }
      if (waiting.has(email)) continue;
      if (await giftCodeForEmail(ctx, email)) continue;
      let paid = pledge.origin !== "stripe";
      if (!paid) {
        paid =
          (await ctx.db
            .query("gifts")
            .withIndex("by_pledge", (q) => q.eq("pledgeId", pledge._id))
            .first()) !== null;
      }
      if (paid) {
        // A paid pledge anywhere makes the person waiting, even if another
        // of their pledges (another city) hasn't been paid yet.
        blocked.delete(email);
        waiting.set(email, { email, donorId: donor._id, name: donor.name });
      } else {
        blocked.set(email, { donorId: donor._id, name: donor.name, reason: "unpaid" });
      }
    }
  }
  return { waiting: [...waiting.values()], blocked: [...blocked.values()] };
}

/** Just the ones the desk can give a code to now. */
export async function listWaitingBackers(ctx: QueryCtx): Promise<WaitingBacker[]> {
  return (await listBackersWithoutGift(ctx)).waiting;
}

/** How many codes are still in the pool (bounded count). */
export async function countUnassignedCodes(ctx: QueryCtx): Promise<number> {
  const rows = await ctx.db
    .query("backerGiftCodes")
    .withIndex("by_assignedAt", (q) => q.eq("assignedAt", undefined))
    .take(SCAN_LIMIT);
  return rows.length;
}
