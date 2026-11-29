import { describe, expect, test } from "vitest";
import { newT, run, setupChapter } from "./setup.helpers";
import { matchOrCreateDonor } from "../lib/givingDonors";

/**
 * Donor match-or-create falls back to the NAME only when nothing contradicts
 * it. Two people can share a name; they can't share an email or a phone.
 * Before this, a second "Ada Backer" with her own email was folded into the
 * first one's record — her pledge, receipts and gift code went to the wrong
 * person.
 */
describe("matchOrCreateDonor: the name is a fallback, not an identity", () => {
  test("same name, different emails: two donors", async () => {
    const t = newT();
    const s = await setupChapter(t);
    const [a, b] = await run(s.t, async (ctx) => [
      await matchOrCreateDonor(ctx, { scope: s.chapterId, name: "Ada Backer", email: "ada1@example.com" }),
      await matchOrCreateDonor(ctx, { scope: s.chapterId, name: "Ada Backer", email: "ada2@example.com" }),
    ]);
    expect(a).not.toBe(b);
  });

  test("same name, different phones: two donors", async () => {
    const t = newT();
    const s = await setupChapter(t);
    const [a, b] = await run(s.t, async (ctx) => [
      await matchOrCreateDonor(ctx, { scope: s.chapterId, name: "Ada Backer", phone: "+15550000001" }),
      await matchOrCreateDonor(ctx, { scope: s.chapterId, name: "Ada Backer", phone: "+15550000002" }),
    ]);
    expect(a).not.toBe(b);
  });

  test("a name-only donor still matches the same name arriving with an email", async () => {
    const t = newT();
    const s = await setupChapter(t);
    const [a, b] = await run(s.t, async (ctx) => [
      await matchOrCreateDonor(ctx, { scope: s.chapterId, name: "Cash Giver" }),
      await matchOrCreateDonor(ctx, { scope: s.chapterId, name: "Cash Giver", email: "cash@example.com" }),
    ]);
    expect(a).toBe(b);
  });

  test("a same-name donor with a conflicting email is skipped for a compatible one", async () => {
    const t = newT();
    const s = await setupChapter(t);
    const ids = await run(s.t, async (ctx) => {
      const withEmail = await matchOrCreateDonor(ctx, {
        scope: s.chapterId,
        name: "Sam Lee",
        email: "sam1@example.com",
      });
      const nameOnly = await ctx.db.insert("donors", {
        scope: s.chapterId,
        kind: "individual",
        name: "Sam Lee",
        status: "active",
        lifetimeCents: 0,
        giftCount: 0,
        source: "manual",
        createdAt: Date.now(),
      });
      const incoming = await matchOrCreateDonor(ctx, {
        scope: s.chapterId,
        name: "Sam Lee",
        email: "sam2@example.com",
      });
      return { withEmail, nameOnly, incoming };
    });
    expect(ids.incoming).toBe(ids.nameOnly);
    expect(ids.incoming).not.toBe(ids.withEmail);
  });

  test("the same email still matches whatever the name", async () => {
    const t = newT();
    const s = await setupChapter(t);
    const [a, b] = await run(s.t, async (ctx) => [
      await matchOrCreateDonor(ctx, { scope: s.chapterId, name: "Ada Backer", email: "ada@example.com" }),
      await matchOrCreateDonor(ctx, { scope: s.chapterId, name: "Ada B.", email: "ADA@example.com" }),
    ]);
    expect(a).toBe(b);
  });
});
