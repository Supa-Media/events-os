/**
 * One-time reimbursement links (Dev2, 2026-12-09).
 *
 * There is no anonymous reimbursement form: on 2026-12-09 anonymous probes
 * filed fake requests through it, so it was removed (#941). Members file in
 * the app. Someone OUTSIDE the team, a guest speaker or a vendor's driver,
 * gets a private link from a team member instead. The link:
 *
 *  - is made only by someone on the chapter's roster
 *    (`requireCreateReimbursementInvite`),
 *  - opens the form at `/reimburse/<slug>?invite=<token>`,
 *  - works for ONE request: `consumeInvite` runs inside the same mutation that
 *    writes the request, so two submits racing on one link can't both land,
 *  - expires after `INVITE_TTL_MS` if nobody uses it.
 *
 * The /api/reimburse/* routes check the invite is open BEFORE they upload a
 * receipt or link a bank account, so a guessed or spent token never reaches
 * the payout provider.
 */
import { ConvexError, v } from "convex/values";
import { internalQuery, mutation } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { requireChapterId } from "./lib/context";
import { requireCreateReimbursementInvite } from "./lib/reimbursementInviteAccess";
import { normalizeEmail } from "./lib/access";
import { siteUrl } from "./lib/siteUrl";

/** How long an unused link stays open. */
export const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** The invite behind `token`, if it is open for this chapter right now. */
export async function findOpenInvite(
  ctx: QueryCtx,
  token: string,
  chapterId: Id<"chapters">,
): Promise<Doc<"reimbursementInvites"> | null> {
  if (!token) return null;
  const row = await ctx.db
    .query("reimbursementInvites")
    .withIndex("by_token", (q) => q.eq("token", token))
    .unique();
  if (!row || row.chapterId !== chapterId) return null;
  if (row.usedAt || row.revokedAt || row.expiresAt <= Date.now()) return null;
  return row;
}

/** Throws unless the invite is open; called by every public write it unlocks. */
export async function requireOpenInvite(
  ctx: QueryCtx,
  token: string,
  chapterId: Id<"chapters">,
): Promise<Doc<"reimbursementInvites">> {
  const row = await findOpenInvite(ctx, token, chapterId);
  if (!row) {
    throw new ConvexError({
      code: "INVITE_CLOSED",
      message:
        "This reimbursement link has already been used or has expired. Ask the person who sent it for a new one.",
    });
  }
  return row;
}

/** Marks the invite used by `reimbursementId`. Same transaction as the write. */
export async function consumeInvite(
  ctx: MutationCtx,
  invite: Doc<"reimbursementInvites">,
  reimbursementId: Id<"reimbursementRequests">,
): Promise<void> {
  await ctx.db.patch(invite._id, { usedAt: Date.now(), reimbursementId });
}

export function inviteUrl(chapterSlug: string, token: string): string {
  const base = siteUrl();
  if (!base || !chapterSlug) return "";
  return `${base}/reimburse/${encodeURIComponent(chapterSlug)}?invite=${encodeURIComponent(token)}`;
}

/** A team member makes a one-time link → `{ url }` to send. */
export const create = mutation({
  args: {
    payeeName: v.optional(v.string()),
    payeeEmail: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ url: string }> => {
    const chapterId = (await requireChapterId(ctx)) as Id<"chapters">;
    const me = await requireCreateReimbursementInvite(ctx, chapterId);
    const chapter = await ctx.db.get(chapterId);
    if (!chapter?.slug) {
      throw new ConvexError({
        code: "NO_SLUG",
        message: "This chapter has no public page address yet.",
      });
    }
    const payeeName = args.payeeName?.trim().slice(0, 120) || undefined;
    const payeeEmail = normalizeEmail(args.payeeEmail?.slice(0, 254)) ?? undefined;
    const token = crypto.randomUUID();
    const now = Date.now();
    await ctx.db.insert("reimbursementInvites", {
      chapterId,
      token,
      createdByPersonId: me._id,
      ...(payeeName ? { payeeName } : {}),
      ...(payeeEmail ? { payeeEmail } : {}),
      createdAt: now,
      expiresAt: now + INVITE_TTL_MS,
    });
    const url = inviteUrl(chapter.slug, token);
    if (!url) {
      throw new ConvexError({
        code: "NO_SITE_URL",
        message: "The public site address isn't configured.",
      });
    }
    return { url };
  },
});

/** For the page and the routes: the open invite's display fields, or null. */
export const openInvite = internalQuery({
  args: { token: v.string(), chapterSlug: v.string() },
  handler: async (ctx, { token, chapterSlug }) => {
    const chapter = await ctx.db
      .query("chapters")
      .withIndex("by_slug", (q) => q.eq("slug", chapterSlug))
      .unique();
    if (!chapter) return null;
    const row = await findOpenInvite(ctx, token, chapter._id);
    if (!row) return null;
    return {
      token: row.token,
      payeeName: row.payeeName,
      payeeEmail: row.payeeEmail,
    };
  },
});
