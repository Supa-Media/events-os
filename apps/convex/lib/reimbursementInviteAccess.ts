/**
 * "May this person make a one-time reimbursement link?" — the gate behind
 * `reimbursementInvites.create`, which lets someone outside the team file one
 * reimbursement without an account (Dev2, 2026-12-09: "team members can still
 * create a private 1 time use reimbursement form that can be sent to people").
 *
 * Today the answer is "anyone on this chapter's roster with an account": the
 * caller must have their own roster person in the chapter. Per the house rule
 * (CLAUDE.md, "Gate It Behind a Power") it is still a named resolver: to
 * narrow it, add `finance.reimbursements.invite` to `SEAT_CAPABILITIES`, list
 * it on the seats that should carry it, and change `hasCreateReimbursementInvite`.
 */
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { viewerPerson } from "./org";

export async function hasCreateReimbursementInvite(
  ctx: QueryCtx,
  chapterId: Id<"chapters">,
): Promise<Doc<"people"> | null> {
  const me = await viewerPerson(ctx, chapterId);
  if (!me || me.isContactOnly === true) return null;
  return me;
}

/** Returns the caller's roster person, who is recorded as the link's maker. */
export async function requireCreateReimbursementInvite(
  ctx: QueryCtx,
  chapterId: Id<"chapters">,
): Promise<Doc<"people">> {
  const me = await hasCreateReimbursementInvite(ctx, chapterId);
  if (!me) {
    throw new ConvexError({
      code: "FORBIDDEN",
      message: "Only people on the team can make a reimbursement link.",
    });
  }
  return me;
}
