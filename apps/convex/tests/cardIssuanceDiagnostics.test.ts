/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";
import { newT, run, setupChapter } from "./setup.helpers";
import { internal } from "../_generated/api";

/** `diagnoseCardIssuance` is read-only and reports the rows `createMyCard`
 *  would act on, Relay rows included. */
describe("diagnoseCardIssuance", () => {
  test("reports the person, their Relay and unlinked Increase rows, and the chapter account", async () => {
    const s = await setupChapter(newT());
    const me = await run(s.t, async (ctx) => {
      const id = await ctx.db.insert("people", {
        chapterId: s.chapterId,
        name: "Austin",
        userId: s.userId,
        isTeamMember: true,
        pwEmail: "Austin@publicworship.life ",
        createdAt: Date.now(),
      });
      await ctx.db.insert("cards", {
        chapterId: s.chapterId,
        cardholderPersonId: id,
        type: "physical",
        source: "legacy",
        last4: "1467",
        status: "active",
        createdAt: Date.now(),
      });
      await ctx.db.insert("cards", {
        chapterId: s.chapterId,
        cardholderPersonId: id,
        type: "virtual",
        source: "increase",
        status: "active",
        createdAt: Date.now(),
      });
      return id;
    });

    const out = await s.t.query(
      internal.cardIssuanceDiagnostics.diagnoseCardIssuance,
      { pwEmail: "austin@publicworship.life" },
    );
    expect(out.peopleFound).toBe(1);
    expect(out.people[0].personId).toBe(me);
    expect(out.people[0].usedByCreateMyCard).toBe(true);
    expect(out.people[0].pwEmailExact).toBe(JSON.stringify("Austin@publicworship.life "));
    const sources = out.people[0].cards.map(
      (c: { source: string; linkedToIncrease: boolean }) =>
        `${c.source}:${c.linkedToIncrease}`,
    );
    expect(sources.sort()).toEqual(["increase:false", "legacy:false"]);
  });
});
