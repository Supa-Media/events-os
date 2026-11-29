/**
 * The backer thank-you gift — the giving desk's side and the email.
 *
 * Why it's a pool of pre-made Shopify codes, and what a row holds:
 * `schema/backerGifts.ts`. Who earns one and when: `lib/backerGifts.ts`.
 *
 * The desk can: see how many codes are left and who has one
 * (`giftCodeSummary`), paste in a new batch (`importGiftCodes`), hand codes
 * to everyone who is waiting (`giveCodesToWaitingBackers`), and set the store
 * link the email and portal point at (`setGiftShopUrl`). All three are
 * behind `requirePortalAdmin` — the named power for managing the backer portal
 * (`lib/backerAccess.ts`), which graduates to `giving.portal.edit` in one place.
 * The pool is org-wide, so the scope asked for is `"central"`.
 */
import { ConvexError, v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./_generated/server";
import { internal } from "./_generated/api";
import { hasPortalAdmin, requirePortalAdmin } from "./lib/backerAccess";
import {
  assignBackerGift,
  countUnassignedCodes,
  getGiftShopUrl,
  GIFT_POOL_LOW_WATER,
  listBackersWithoutGift,
  listWaitingBackers,
  MAX_IMPORT_CODES,
  parseGiftCodeLines,
} from "./lib/backerGifts";
import { renderBackerGiftEmail } from "./lib/backerGiftEmail";
import { greetingName } from "./lib/backerWelcomeEmail";
import { backerPortalUrl } from "./lib/siteUrl";
import { requireUserId } from "./lib/context";
import { sendEmail } from "./ticketingEmails";
import type { Id } from "./_generated/dataModel";

/** How many recent assignments the desk's list shows. */
const RECENT_ASSIGNED = 200;

/** Whether the caller manages the gift codes — decides whether the Giving
 *  desk shows the Gift codes button at all, on any chapter's view. The pool
 *  is shared by every chapter, so it's one answer everywhere. */
export const canManageGiftCodes = query({
  args: {},
  returns: v.boolean(),
  handler: async (ctx) => await hasPortalAdmin(ctx, "central"),
});

export const giftCodeSummary = query({
  args: {},
  returns: v.object({
    available: v.number(),
    lowWater: v.number(),
    shopUrl: v.union(v.string(), v.null()),
    waiting: v.array(v.object({ email: v.string(), name: v.string() })),
    // Current backers who can't get a code yet, and why — so every backer is
    // accounted for on the screen.
    blocked: v.array(
      v.object({
        donorId: v.id("donors"),
        name: v.string(),
        reason: v.union(v.literal("no_email"), v.literal("unpaid")),
      }),
    ),
    assigned: v.array(
      v.object({
        code: v.string(),
        email: v.string(),
        assignedAt: v.number(),
        emailed: v.boolean(),
      }),
    ),
  }),
  handler: async (ctx) => {
    await requirePortalAdmin(ctx, "central");
    const available = await countUnassignedCodes(ctx);
    const { waiting, blocked } = await listBackersWithoutGift(ctx);
    const assignedRows = await ctx.db
      .query("backerGiftCodes")
      .withIndex("by_assignedAt", (q) => q.gt("assignedAt", 0))
      .order("desc")
      .take(RECENT_ASSIGNED);
    return {
      available,
      lowWater: GIFT_POOL_LOW_WATER,
      shopUrl: await getGiftShopUrl(ctx),
      waiting: waiting.map((w) => ({ email: w.email, name: w.name })),
      blocked,
      assigned: assignedRows.map((r) => ({
        code: r.code,
        email: r.assignedEmail ?? "",
        assignedAt: r.assignedAt ?? 0,
        emailed: r.emailedAt !== undefined,
      })),
    };
  },
});

/** Add a batch of codes made in Shopify. Codes already in the table are
 *  skipped, so pasting the same file twice is harmless. */
export const importGiftCodes = mutation({
  args: { text: v.string() },
  returns: v.object({ added: v.number(), skipped: v.number() }),
  handler: async (ctx, { text }) => {
    await requirePortalAdmin(ctx, "central");
    const userId = (await requireUserId(ctx)) as Id<"users">;
    let lines;
    try {
      lines = parseGiftCodeLines(text);
    } catch (err) {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    if (lines.length === 0) {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: "Paste at least one code.",
      });
    }
    if (lines.length > MAX_IMPORT_CODES) {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: `At most ${MAX_IMPORT_CODES} codes per import.`,
      });
    }
    let added = 0;
    let skipped = 0;
    const now = Date.now();
    for (const line of lines) {
      const existing = await ctx.db
        .query("backerGiftCodes")
        .withIndex("by_code", (q) => q.eq("code", line.code))
        .first();
      if (existing) {
        skipped += 1;
        continue;
      }
      await ctx.db.insert("backerGiftCodes", {
        code: line.code,
        ...(line.shippingCode ? { shippingCode: line.shippingCode } : {}),
        importedAt: now,
        importedBy: userId,
      });
      added += 1;
    }
    return { added, skipped };
  },
});

/** Set (or clear, with an empty string) the store link backers are sent to. */
export const setGiftShopUrl = mutation({
  args: { shopUrl: v.string() },
  returns: v.null(),
  handler: async (ctx, { shopUrl }) => {
    await requirePortalAdmin(ctx, "central");
    const userId = (await requireUserId(ctx)) as Id<"users">;
    const trimmed = shopUrl.trim();
    if (trimmed) {
      let parsed: URL | null = null;
      try {
        parsed = new URL(trimmed);
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.protocol !== "https:") {
        throw new ConvexError({
          code: "INVALID_ARGUMENT",
          message: "The store link must be a full https:// address.",
        });
      }
    }
    const stamp = { updatedAt: Date.now(), updatedBy: userId };
    const existing = await ctx.db.query("backerGiftSettings").first();
    if (existing) {
      // `undefined` in a patch removes the field — clearing the link.
      await ctx.db.patch(existing._id, { ...stamp, shopUrl: trimmed || undefined });
    } else {
      await ctx.db.insert("backerGiftSettings", {
        ...stamp,
        ...(trimmed ? { shopUrl: trimmed } : {}),
      });
    }
    return null;
  },
});

/**
 * Give a code to everyone waiting: current backers who never had one, and
 * anyone who became a backer while the pool was empty. Each fresh assignment
 * emails that backer, so this is a deliberate press on the desk and never
 * runs by itself. Safe to press twice: a person who has a code is not waiting.
 */
export const giveCodesToWaitingBackers = mutation({
  args: {},
  returns: v.object({ given: v.number(), stillWaiting: v.number() }),
  handler: async (ctx) => {
    await requirePortalAdmin(ctx, "central");
    const waiting = await listWaitingBackers(ctx);
    let given = 0;
    for (const backer of waiting) {
      const result = await assignBackerGift(ctx, backer);
      if (!result) break; // pool ran dry; the rest keep waiting
      if (result.fresh) given += 1;
    }
    return { given, stillWaiting: waiting.length - given };
  },
});

// ── The email ────────────────────────────────────────────────────────────────

export const getGiftEmailPayload = internalQuery({
  args: { codeId: v.id("backerGiftCodes") },
  returns: v.union(
    v.null(),
    v.object({
      email: v.string(),
      name: v.string(),
      code: v.string(),
      shippingCode: v.union(v.string(), v.null()),
      shopUrl: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, { codeId }) => {
    const row = await ctx.db.get(codeId);
    if (!row?.assignedEmail) return null;
    const donor = row.assignedDonorId ? await ctx.db.get(row.assignedDonorId) : null;
    return {
      email: row.assignedEmail,
      name: donor?.name ?? "",
      code: row.code,
      shippingCode: row.shippingCode ?? null,
      shopUrl: await getGiftShopUrl(ctx),
    };
  },
});

/** Stamp `emailedAt` if unset; `true` only for the call that stamped it. The
 *  stamp lands before the send, so a retry can never mail a code twice. */
export const claimGiftEmail = internalMutation({
  args: { codeId: v.id("backerGiftCodes") },
  returns: v.boolean(),
  handler: async (ctx, { codeId }) => {
    const row = await ctx.db.get(codeId);
    if (!row || row.emailedAt !== undefined) return false;
    await ctx.db.patch(codeId, { emailedAt: Date.now() });
    return true;
  },
});

export const sendBackerGiftEmail = internalAction({
  args: { codeId: v.id("backerGiftCodes") },
  returns: v.null(),
  handler: async (ctx, { codeId }) => {
    const payload = await ctx.runQuery(internal.backerGifts.getGiftEmailPayload, {
      codeId,
    });
    if (!payload) return null;
    const claimed = await ctx.runMutation(internal.backerGifts.claimGiftEmail, {
      codeId,
    });
    if (!claimed) return null;
    const { subject, html } = renderBackerGiftEmail({
      firstName: greetingName(payload.name),
      code: payload.code,
      shippingCode: payload.shippingCode,
      shopUrl: payload.shopUrl,
      portalUrl: backerPortalUrl(),
    });
    await sendEmail(ctx, { to: payload.email, subject, html });
    return null;
  },
});
