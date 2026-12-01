/**
 * Backers who pay by BANK DEBIT (ACH): checkout finished, money not yet moved.
 *
 * A backer checkout paid by card completes `paid`, and the pledge goes active
 * straight away. Paid by bank, `checkout.session.completed` arrives `unpaid`
 * and the first month clears 2–4 business days later on `invoice.paid`, which
 * is when the pledge goes active, joins the backer count, and earns the gift
 * code (`lib/backerGifts.ts`: "people aren't considered backers until their
 * first payment"). That rule stays. What was missing is everything in between:
 * the backer heard nothing at all, and the city page showed no sign of them
 * (AJ backing New York, 2026-12-01).
 *
 * `markPledgeBankPending` runs on the unsettled completion. It links the
 * Stripe subscription (so `invoice.paid` resolves the pledge directly), stamps
 * `bankPendingAt`, and sends one "your bank payment is on its way" email. The
 * public city page shows these pledges as "clearing", next to the count and
 * never inside it (`clearingBackerCount`).
 */
import { BACKER_UNIT_CENTS } from "@events-os/shared";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  type QueryCtx,
} from "./_generated/server";
import { renderBankPendingEmail } from "./lib/backerPortalEmails";
import { writePledgeEvent } from "./lib/givingAudit";
import type { GivingScope } from "./lib/givingAccess";
import { recomputeChapterBackerCount } from "./givingPledges";
import { assignBackerGift, backerEmailFor } from "./lib/backerGifts";
import { greetingName } from "./lib/backerWelcomeEmail";
import { backerPortalUrl } from "./lib/siteUrl";
import { sendEmail } from "./ticketingEmails";

/**
 * How long a bank-debit pledge shows as "clearing" before the page stops
 * believing it. A debit clears or fails within a week; a failed one also ends
 * the subscription (`incomplete_expired` → `canceled`), so this is only a
 * backstop against a pledge stuck `incomplete` forever.
 */
export const CLEARING_WINDOW_MS = 14 * 24 * 60 * 60_000;
const CLEARING_SCAN_LIMIT = 500;

export const markPledgeBankPending = internalMutation({
  args: {
    pledgeId: v.string(),
    stripeCustomerId: v.optional(v.string()),
    stripeSubscriptionId: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const pledgeId = ctx.db.normalizeId("pledges", args.pledgeId);
    if (!pledgeId) return false;
    const pledge = await ctx.db.get(pledgeId);
    // Only a pledge still waiting on its first payment. An already-active one
    // (invoice.paid won the race) needs neither the stamp nor the email.
    if (!pledge || pledge.status !== "incomplete") return false;
    if (pledge.bankPendingAt !== undefined) return false; // redelivery

    await ctx.db.patch(pledgeId, {
      bankPendingAt: Date.now(),
      ...(args.stripeCustomerId && !pledge.stripeCustomerId
        ? { stripeCustomerId: args.stripeCustomerId }
        : {}),
      ...(args.stripeSubscriptionId && !pledge.stripeSubscriptionId
        ? { stripeSubscriptionId: args.stripeSubscriptionId }
        : {}),
    });
    await ctx.scheduler.runAfter(
      0,
      internal.backerBankPending.sendBankPendingEmail,
      { pledgeId },
    );
    return true;
  },
});

/**
 * A DESK EXCEPTION, run by hand: count one bank-paying backer before their
 * first month clears, because the desk vouches for them (AJ Okey-Uche, New
 * York, 2026-12-01, on the owner's word).
 *
 * Moves the pledge to `active` and recounts, and sends NOTHING: the welcome
 * and the gift code still wait for `invoice.paid`, which is where
 * `recordPledgeInvoice` sees the first gift and claims the announcement.
 * Never called by code — the rule for everyone else is unchanged.
 */
export const countBankBackerNow = internalMutation({
  args: { pledgeId: v.id("pledges"), note: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { pledgeId, note }) => {
    const pledge = await ctx.db.get(pledgeId);
    if (!pledge || pledge.status !== "incomplete") return false;
    if (pledge.bankPendingAt === undefined) return false; // bank backers only
    await ctx.db.patch(pledgeId, {
      status: "active",
      startedAt: pledge.startedAt ?? Date.now(),
    });
    await writePledgeEvent(ctx, {
      pledgeId,
      scope: pledge.scope as GivingScope,
      kind: "status",
      from: "Incomplete",
      to: "Active",
      note,
    });
    await recomputeChapterBackerCount(ctx, pledge.scope as GivingScope);
    return true;
  },
});

/**
 * The other half of the desk exception: hand a vouched-for bank backer their
 * gift code today instead of on `invoice.paid`. Only for a pledge already
 * counted by `countBankBackerNow`. Sends the standalone gift email now; the
 * WELCOME still waits for the money, because it says the first month has been
 * received. `invoice.paid` later finds the code already assigned and gives
 * no second one.
 */
export const giveGiftCodeNow = internalMutation({
  args: { pledgeId: v.id("pledges") },
  returns: v.boolean(),
  handler: async (ctx, { pledgeId }) => {
    const pledge = await ctx.db.get(pledgeId);
    if (!pledge || pledge.status !== "active") return false;
    if (pledge.bankPendingAt === undefined) return false; // exception only
    if (pledge.amountCents < BACKER_UNIT_CENTS) return false;
    const donor = await ctx.db.get(pledge.donorId);
    if (!donor) return false;
    const email = await backerEmailFor(ctx, donor);
    if (!email) return false;
    const result = await assignBackerGift(ctx, { email, donorId: donor._id });
    return result?.fresh === true;
  },
});

export const sendBankPendingEmail = internalAction({
  args: { pledgeId: v.id("pledges") },
  returns: v.null(),
  handler: async (ctx, { pledgeId }) => {
    const payload = await ctx.runQuery(
      internal.givingPledges.getBackerWelcomePayload,
      { pledgeId },
    );
    if (!payload) return null;
    const { subject, html } = renderBankPendingEmail({
      firstName: greetingName(payload.name),
      monthlyCents: payload.monthlyCents,
      chapterName: payload.chapterName,
      isBacker: payload.isBacker,
      portalUrl: backerPortalUrl(),
    });
    await sendEmail(ctx, { to: payload.email, subject, html });
    return null;
  },
});

/**
 * Backers at or above the backer unit whose first bank payment is still
 * clearing — shown beside the public count, never added to it.
 */
export async function clearingBackerCount(
  ctx: QueryCtx,
  chapterId: Id<"chapters">,
): Promise<number> {
  const since = Date.now() - CLEARING_WINDOW_MS;
  const incomplete = await ctx.db
    .query("pledges")
    .withIndex("by_scope_and_status", (q) =>
      q.eq("scope", chapterId).eq("status", "incomplete"),
    )
    .order("desc")
    .take(CLEARING_SCAN_LIMIT);
  return incomplete.filter(
    (p) =>
      p.bankPendingAt !== undefined &&
      p.bankPendingAt >= since &&
      p.amountCents >= BACKER_UNIT_CENTS,
  ).length;
}
