/**
 * The Academy reading list: everyone reads it (the built-in default until the
 * first save), only the Edit Academy courses power changes it, and a save
 * replaces the whole list in order.
 */
import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import { DEFAULT_READING_LIST } from "@events-os/shared";
import { runSeedSeatDefs } from "../migrations/0022_seed_seat_defs";
import { newT, run, setupChapter } from "./setup.helpers";

async function member(
  t: ReturnType<typeof newT>,
  opts: { email: string; seat?: string },
) {
  const s = await setupChapter(t, { email: opts.email });
  await run(t, async (ctx) => {
    const personId = await ctx.db.insert("people", {
      chapterId: s.chapterId,
      name: opts.email.split("@")[0],
      email: s.email,
      userId: s.userId,
      isTeamMember: true,
      createdAt: Date.now(),
    });
    if (opts.seat) {
      const def = await ctx.db
        .query("seatDefs")
        .withIndex("by_slug", (q) => q.eq("slug", opts.seat!))
        .first();
      await ctx.db.insert("seatAssignments", {
        seatDefId: def!._id,
        scope: "central",
        personId,
        createdAt: Date.now(),
      });
    }
  });
  return s;
}

async function seeded() {
  const t = newT();
  await run(t, (ctx) => runSeedSeatDefs(ctx));
  const editor = await member(t, { email: "trainer@publicworship.life", seat: "training_associate" });
  const reader = await member(t, { email: "reader@publicworship.life" });
  return { t, editor, reader };
}

const BOOK = { title: "A Book", author: "An Author", why: "Because." };

describe("the Academy reading list", () => {
  test("shows the built-in list until someone saves one", async () => {
    const { reader } = await seeded();
    const list = await reader.as.query(api.academyReadingList.get, {});
    expect(list.books).toEqual(DEFAULT_READING_LIST);
    expect(list.canEdit).toBe(false);
    expect(list.updatedAt).toBeNull();
  });

  test("only the Edit Academy courses power can change it", async () => {
    const { reader } = await seeded();
    await expect(
      reader.as.mutation(api.academyReadingList.save, { books: [BOOK] }),
    ).rejects.toThrow(/Edit Academy courses/);
  });

  test("a save replaces the list, trimmed and in order, for everyone", async () => {
    const { editor, reader } = await seeded();
    expect((await editor.as.query(api.academyReadingList.get, {})).canEdit).toBe(true);
    await editor.as.mutation(api.academyReadingList.save, {
      books: [
        { ...BOOK, title: "  Second  ", ebookUrl: "  " },
        { ...BOOK, printUrl: "https://example.com/book" },
      ],
    });
    // Saving again updates the one row rather than adding another.
    await editor.as.mutation(api.academyReadingList.save, {
      books: [{ ...BOOK, printUrl: "https://example.com/book" }, { ...BOOK, title: "Second" }],
    });
    const list = await reader.as.query(api.academyReadingList.get, {});
    expect(list.books).toEqual([
      { ...BOOK, printUrl: "https://example.com/book" },
      { ...BOOK, title: "Second" },
    ]);
    expect(list.updatedByName).toBe("trainer");
  });

  test("an empty list is allowed; a book missing its title or with a bad link is not", async () => {
    const { editor, reader } = await seeded();
    await editor.as.mutation(api.academyReadingList.save, { books: [] });
    expect((await reader.as.query(api.academyReadingList.get, {})).books).toEqual([]);
    await expect(
      editor.as.mutation(api.academyReadingList.save, { books: [{ ...BOOK, title: " " }] }),
    ).rejects.toThrow(/needs a title/);
    await expect(
      editor.as.mutation(api.academyReadingList.save, {
        books: [{ ...BOOK, coverUrl: "javascript:alert(1)" }],
      }),
    ).rejects.toThrow(/http/);
  });
});
