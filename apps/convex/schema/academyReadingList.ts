import { defineTable } from "convex/server";
import { v } from "convex/values";

/** One book on the Academy reading list (`ReadingListBook` in `@events-os/shared`). */
export const readingListBookValidator = v.object({
  title: v.string(),
  author: v.string(),
  why: v.string(),
  coverUrl: v.optional(v.string()),
  printUrl: v.optional(v.string()),
  ebookUrl: v.optional(v.string()),
  audioUrl: v.optional(v.string()),
});

/**
 * The Academy reading list, org-wide (there is one Academy). At most ONE row:
 * absent means nobody has saved the list in the app yet, so everyone sees
 * `DEFAULT_READING_LIST` from code. Edited in `academyReadingList.ts` behind
 * `people.academy.edit`.
 */
export const academyReadingList = defineTable({
  books: v.array(readingListBookValidator),
  updatedAt: v.number(),
  updatedByName: v.string(),
});
