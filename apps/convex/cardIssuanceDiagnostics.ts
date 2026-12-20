import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { readSandbox } from "./financeSettings";

/**
 * READ-ONLY ops diagnostic: why can't this person get an Increase card?
 *
 * Built for the 2026-12-12 case where one member's "Finish setting up my card"
 * kept failing while everyone else's cards issued fine. It writes nothing and
 * calls no vendor; it only reports what `createMyCard` would act on, so the
 * cause can be read off production without asking the member to retry:
 *  - every roster row with this work email (a person can have several: one
 *    per chapter, or a duplicate), and which one `createMyCard` would use
 *    (the row in the user's FIRST `userChapters` membership, same as
 *    `requireChapterId` + `viewerPerson`);
 *  - every `cards` row on those people (Relay rows included), with whether it
 *    is linked to an Increase card;
 *  - every Increase account row for those chapters (a chapter with two
 *    same-mode rows is ambiguous: `getChapterAccountForMode` takes the first);
 *  - the stored card-art profile for each mode.
 *
 * Run it from CI (read only):
 *   gh workflow run run-convex-function.yml \
 *     -f function=cardIssuanceDiagnostics:diagnoseCardIssuance \
 *     -f args='{"pwEmail":"someone@publicworship.life"}'
 */
export const diagnoseCardIssuance = internalQuery({
  args: { pwEmail: v.string() },
  returns: v.any(),
  handler: async (ctx, { pwEmail }) => {
    const target = pwEmail.trim().toLowerCase();
    const sandboxMode = await readSandbox(ctx);

    const people: Doc<"people">[] = [];
    for await (const p of ctx.db.query("people")) {
      if ((p.pwEmail ?? "").trim().toLowerCase() === target) people.push(p);
    }

    const userIds = [
      ...new Set(people.map((p) => p.userId).filter((u): u is Id<"users"> => !!u)),
    ];
    const memberships = await Promise.all(
      userIds.map(async (userId) => ({
        userId,
        chapters: (
          await ctx.db
            .query("userChapters")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .collect()
        ).map((m) => m.chapterId),
      })),
    );

    const chapterIds = new Set<string>();
    const peopleOut = await Promise.all(
      people.map(async (p) => {
        chapterIds.add(p.chapterId);
        const cards = await ctx.db
          .query("cards")
          .withIndex("by_cardholder", (q) => q.eq("cardholderPersonId", p._id))
          .collect();
        for (const c of cards) chapterIds.add(c.chapterId);
        const firstChapter = memberships.find((m) => m.userId === p.userId)
          ?.chapters[0];
        return {
          personId: p._id,
          name: p.name,
          chapterId: p.chapterId,
          hasUser: !!p.userId,
          isPlaceholder: p.isPlaceholder === true,
          pwEmailExact: JSON.stringify(p.pwEmail ?? null),
          usedByCreateMyCard:
            !!p.userId && p.isPlaceholder !== true && firstChapter === p.chapterId,
          cards: cards.map((c) => ({
            cardId: c._id,
            chapterId: c.chapterId,
            source: c.source ?? "increase",
            status: c.status,
            type: c.type,
            linkedToIncrease: !!c.increaseCardId,
            increaseCardId: c.increaseCardId ?? null,
            last4: c.last4 ?? null,
            createdAt: new Date(c.createdAt).toISOString(),
          })),
        };
      }),
    );

    const accounts = [];
    for (const chapterId of chapterIds) {
      const rows = await ctx.db
        .query("increaseAccounts")
        .withIndex("by_chapter", (q) =>
          q.eq("chapterId", chapterId as Id<"chapters"> | "central"),
        )
        .collect();
      for (const a of rows) {
        accounts.push({
          chapterId,
          rowId: a._id,
          sandbox: a.sandbox ?? null,
          onboardingStatus: a.onboardingStatus,
          increaseAccountId: a.increaseAccountId ?? null,
        });
      }
    }

    const settings = await ctx.db.query("financeSettings").first();
    const art = (c: { profileId?: string; profileStatus?: string } | undefined) =>
      c ? { profileId: c.profileId ?? null, profileStatus: c.profileStatus ?? null } : null;

    return {
      sandboxMode,
      peopleFound: people.length,
      memberships,
      people: peopleOut,
      accounts,
      cardArt: { production: art(settings?.cardArt), sandbox: art(settings?.cardArtSandbox) },
    };
  },
});
