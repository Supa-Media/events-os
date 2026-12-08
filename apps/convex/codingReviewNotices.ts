/**
 * "A CODING NEEDS YOUR REVIEW" — sent shortly after a coding is submitted,
 * not the next morning.
 *
 * Dev2, 2026-12-08: "could you please notify the financial manager, treasurer
 * or executive director whenever there's codings to approve via email? Please
 * only notify the executive director whenever he needs to approve codings
 * that the financial manager cannot approve."
 *
 * Before this, the only reviewer email was the daily sweep
 * (`cards.sendCodingReviewReminders`), which waited a full day after
 * submission and then went out at 8am Eastern, so a coding submitted in the
 * evening was first mentioned about a day and a half later.
 *
 * WHO is unchanged and lives in one place: `lib/codingReviewRouting.ts`, read
 * through `cards.getCodingReviewDigests`. The chapter's Treasurer (Central:
 * the Financial Manager) is told by default; the director side (a Chapter
 * Director, or the Executive Director at Central) is told only when the
 * Treasurer/FM coded it themselves, or when nobody on the bookkeeper side is
 * free. So the ED hears only about codings the FM cannot approve.
 *
 * BATCHED. Every submit schedules this five minutes out
 * (`lib/transactionCoding.ts#scheduleReviewerNotice`); each run claims
 * every submitted coding nobody has been told about yet and mails one email
 * per reviewer. Somebody coding ten charges in a row produces one email, not
 * ten, and the claim stamps `reviewerRemindedAt` in the same transaction so
 * two runs can never mail the same coding. The daily sweep then treats that
 * stamp like its own nudge and follows up only if the coding is still
 * waiting a week later.
 */
import { internalAction, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { CENTRAL, DAY_MS } from "@events-os/shared";
import { listActiveChapters } from "./lib/chapters";
import type { FinanceScope } from "./lib/finance";
import { notifyCodingReviewDigest } from "./cards";

/** Only codings submitted (or resubmitted) this recently count as new. An
 *  older un-told coding is the daily sweep's job, under its backlog rules. */
const NEW_CODING_WINDOW_MS = 2 * DAY_MS;
/** At most this many codings per email run, same cap as the daily sweep. */
const NOTICE_BATCH_LIMIT = 25;
/** Bound on the book scan. */
const BOOK_SCAN_LIMIT = 1000;

/** Claim (stamp) every newly submitted coding no reviewer has been told
 *  about, oldest first, and return their ids. */
export const claimNewCodingsForReview = internalMutation({
  args: {},
  returns: v.array(v.id("transactionCodings")),
  handler: async (ctx): Promise<Id<"transactionCodings">[]> => {
    const now = Date.now();
    const since = now - NEW_CODING_WINDOW_MS;
    const books: FinanceScope[] = [
      CENTRAL,
      ...(await listActiveChapters(ctx, BOOK_SCAN_LIMIT)).map((c) => c._id),
    ];
    const fresh: Doc<"transactionCodings">[] = [];
    for (const book of books) {
      const rows = await ctx.db
        .query("transactionCodings")
        .withIndex("by_chapter_and_status", (q) =>
          q.eq("chapterId", book).eq("status", "submitted"),
        )
        .take(BOOK_SCAN_LIMIT);
      for (const row of rows) {
        if (row.reviewerRemindedAt != null) continue;
        // `updatedAt`, not `submittedAt`: a resubmission keeps its first
        // submittedAt but is new work for the reviewer.
        if (row.updatedAt < since) continue;
        fresh.push(row);
      }
    }
    fresh.sort((a, b) => a.updatedAt - b.updatedAt);
    const batch = fresh.slice(0, NOTICE_BATCH_LIMIT);
    for (const row of batch) {
      await ctx.db.patch(row._id, { reviewerRemindedAt: now });
    }
    return batch.map((r) => r._id);
  },
});

/** Mail each assigned reviewer about the codings just claimed. Best-effort
 *  per email, like the daily sweep. */
export const sendNewCodingReviewNotices = internalAction({
  args: {},
  returns: v.object({ codings: v.number(), reviewersEmailed: v.number() }),
  handler: async (
    ctx,
  ): Promise<{ codings: number; reviewersEmailed: number }> => {
    const codingIds: Id<"transactionCodings">[] = await ctx.runMutation(
      internal.codingReviewNotices.claimNewCodingsForReview,
      {},
    );
    if (codingIds.length === 0) return { codings: 0, reviewersEmailed: 0 };
    const digests = await ctx.runQuery(internal.cards.getCodingReviewDigests, {
      codingIds,
    });
    for (const digest of digests) {
      try {
        await notifyCodingReviewDigest(ctx, digest);
      } catch (err) {
        console.error(
          "sendNewCodingReviewNotices: email failed",
          digest.email,
          err,
        );
      }
    }
    return { codings: codingIds.length, reviewersEmailed: digests.length };
  },
});
