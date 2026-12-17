/**
 * The Academy reading list: every approved member reads it; anyone holding
 * the Edit Academy courses power (`people.academy.edit`) changes it.
 *
 * Until the first save, the list is `DEFAULT_READING_LIST` from
 * `@events-os/shared`. Saving writes the whole list (order included) to the
 * single `academyReadingList` row. Like a course publish, a save is the
 * editor's own call with no second approver.
 */
import { query, mutation } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { ConvexError, v } from "convex/values";
import {
  DEFAULT_READING_LIST,
  normalizeReadingList,
  readingListProblems,
} from "@events-os/shared";
import { readingListBookValidator } from "./schema/academyReadingList";
import { requireAccess, requireUserId } from "./lib/context";
import { callerPersonIds } from "./lib/seatStructure";
import {
  hasAcademyEditPower,
  requireAcademyEditPower,
} from "./lib/academyContentAccess";

/** The list as learners see it, plus whether the caller may edit it. */
export const get = query({
  args: {},
  handler: async (ctx) => {
    await requireAccess(ctx);
    const row = await ctx.db.query("academyReadingList").first();
    return {
      books: row?.books ?? DEFAULT_READING_LIST,
      updatedAt: row?.updatedAt ?? null,
      updatedByName: row?.updatedByName ?? null,
      canEdit: await hasAcademyEditPower(ctx),
    };
  },
});

/** Replaces the whole list. */
export const save = mutation({
  args: { books: v.array(readingListBookValidator) },
  handler: async (ctx, { books }) => {
    await requireAcademyEditPower(ctx);
    const problems = readingListProblems(books);
    if (problems.length > 0) {
      throw new ConvexError({ code: "INVALID", message: problems.join(" ") });
    }
    const userId = (await requireUserId(ctx)) as Id<"users">;
    const [personId] = await callerPersonIds(ctx, userId);
    const person = personId ? await ctx.db.get(personId) : null;
    const fields = {
      books: normalizeReadingList(books),
      updatedAt: Date.now(),
      updatedByName: person?.name?.trim() || "Someone",
    };
    const row = await ctx.db.query("academyReadingList").first();
    if (row) await ctx.db.patch(row._id, fields);
    else await ctx.db.insert("academyReadingList", fields);
  },
});
