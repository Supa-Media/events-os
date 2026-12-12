/// <reference types="vite/client" />
import { afterEach, describe, expect, test } from "vitest";
import { ConvexError } from "convex/values";
import { newT, run, setupChapter, type ChapterSetup } from "./setup.helpers";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";

/**
 * `cards.createMyCard` — a member creates their OWN Increase card from My Card,
 * no request or approval (founder call, 2026-10-02). Covers: a seatless member
 * gets a card; a Relay-only holder gets a SEPARATE Increase card (the Relay row
 * is untouched); a second tap returns the same card; the email-eligibility and
 * Academy-prerequisite gates still apply. Runs without `INCREASE_API_KEY`, so
 * the card is the degraded (no Increase id) row — the gate is what's tested.
 */

async function seedMe(
  s: ChapterSetup,
  // `null` seeds someone with no `@publicworship.life` email.
  pwEmail: string | null = "me@publicworship.life",
): Promise<Id<"people">> {
  return await run(s.t, (ctx) =>
    ctx.db.insert("people", {
      chapterId: s.chapterId,
      name: "Carolyn",
      userId: s.userId,
      isTeamMember: true,
      pwEmail: pwEmail ?? undefined,
      createdAt: Date.now(),
    }),
  );
}

async function cardsOf(s: ChapterSetup, personId: Id<"people">) {
  return await run(s.t, (ctx) =>
    ctx.db
      .query("cards")
      .withIndex("by_cardholder", (q) => q.eq("cardholderPersonId", personId))
      .collect(),
  );
}

async function errorCode(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    if (err instanceof ConvexError) {
      return (err as ConvexError<{ code?: string }>).data.code ?? "ConvexError";
    }
    throw err;
  }
}

describe("createMyCard", () => {
  test("a member with no finance seat creates their own virtual card", async () => {
    const s = await setupChapter(newT());
    const me = await seedMe(s);

    const card = await s.as.action(api.cards.createMyCard, {});
    expect(card.cardholderPersonId).toBe(me);
    expect(card.type).toBe("virtual");
    expect(card.status).toBe("active");
    expect(card.monthlyCapCents).toBeNull();
    expect((await cardsOf(s, me)).length).toBe(1);
  });

  test("a Relay-only holder gets a separate Increase card; the Relay row is untouched", async () => {
    const s = await setupChapter(newT());
    const me = await seedMe(s);
    const relayId = await run(s.t, (ctx) =>
      ctx.db.insert("cards", {
        chapterId: s.chapterId,
        cardholderPersonId: me,
        type: "physical",
        source: "legacy",
        last4: "1467",
        status: "locked",
        createdAt: Date.now(),
      }),
    );

    const card = await s.as.action(api.cards.createMyCard, {});
    expect(card.id).not.toBe(relayId);
    const rows = await cardsOf(s, me);
    expect(rows.length).toBe(2);
    const relay = rows.find((r) => r._id === relayId)!;
    expect(relay.source).toBe("legacy");
    expect(relay.last4).toBe("1467");
    expect(relay.increaseCardId).toBeUndefined();
  });

  test("a second tap returns the same card instead of minting another", async () => {
    const s = await setupChapter(newT());
    const me = await seedMe(s);

    const first = await s.as.action(api.cards.createMyCard, {});
    const second = await s.as.action(api.cards.createMyCard, {});
    expect(second.id).toBe(first.id);
    expect((await cardsOf(s, me)).length).toBe(1);
  });

  test("still refuses someone without a @publicworship.life email", async () => {
    const s = await setupChapter(newT());
    const me = await seedMe(s, null);

    expect(await errorCode(s.as.action(api.cards.createMyCard, {}))).toBe(
      "NOT_CARD_ELIGIBLE",
    );
    expect((await cardsOf(s, me)).length).toBe(0);
  });

  test("still refuses while the Academy prerequisite is unfinished", async () => {
    const s = await setupChapter(newT());
    const me = await seedMe(s);
    await run(s.t, (ctx) =>
      ctx.db.insert("financeSettings", {
        sandboxMode: false,
        cardPrerequisiteCourseSlug: "finances-for-everyone",
        updatedAt: Date.now(),
      }),
    );

    expect(await errorCode(s.as.action(api.cards.createMyCard, {}))).toBe(
      "CARD_PREREQUISITE_INCOMPLETE",
    );
    expect((await cardsOf(s, me)).length).toBe(0);
  });

  test("refuses a caller with no roster profile", async () => {
    const s = await setupChapter(newT());
    expect(await errorCode(s.as.action(api.cards.createMyCard, {}))).toBe(
      "NO_PERSON",
    );
  });
});

// ── A card is never saved as "Active" with no Increase card behind it ───────
//
// Production, 2026-12-12: a member made their own card, Increase was never
// reached, and Chapter OS still saved and showed an "Active" card. Its details
// could never be shown ("This card isn't linked to Increase yet") and the
// Increase dashboard had no card for them. With Increase wired up (a key for
// the current environment), issuance now either links a real card or fails
// out loud; an unlinked row reads `linkedToIncrease: false`, and tapping
// "Finish setting up my card" retries on that same row.
describe("createMyCard with Increase wired up", () => {
  const ENV = ["INCREASE_API_KEY", "INCREASE_SANDBOX_API_KEY", "INCREASE_API_BASE"] as const;
  const originalFetch = globalThis.fetch;
  const originalEnv: Partial<Record<(typeof ENV)[number], string>> = {};
  for (const k of ENV) originalEnv[k] = process.env[k];

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const k of ENV) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  async function seedAccount(s: ChapterSetup): Promise<void> {
    await run(s.t, (ctx) =>
      ctx.db.insert("increaseAccounts", {
        chapterId: s.chapterId,
        sandbox: false,
        onboardingStatus: "active",
        increaseAccountId: "acct_prod_1",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );
  }

  /** Every request fails with `status`, or `POST /cards` answers `card`. */
  function mockFetch(card: Record<string, unknown> | null, status = 500) {
    const posts: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST" && url.includes("/cards")) {
        posts.push(url);
        if (card === null) {
          return new Response(JSON.stringify({ title: "boom" }), { status });
        }
        return new Response(JSON.stringify(card), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;
    return posts;
  }

  test("no active Increase account: refuses, and writes no card", async () => {
    const s = await setupChapter(newT());
    const me = await seedMe(s);
    process.env.INCREASE_API_KEY = "prod_key";
    const posts = mockFetch({ id: "card_x", last4: "1111" });

    expect(await errorCode(s.as.action(api.cards.createMyCard, {}))).toBe(
      "NO_INCREASE_ACCOUNT",
    );
    expect((await cardsOf(s, me)).length).toBe(0);
    expect(posts.length).toBe(0);
  });

  test("Increase refuses the card: fails out loud, and the row reads as not linked", async () => {
    const s = await setupChapter(newT());
    const me = await seedMe(s);
    await seedAccount(s);
    process.env.INCREASE_API_KEY = "prod_key";
    delete process.env.INCREASE_API_BASE;
    mockFetch(null, 500);

    let message = "";
    try {
      await s.as.action(api.cards.createMyCard, {});
    } catch (err) {
      expect(err).toBeInstanceOf(ConvexError);
      const data = (err as ConvexError<{ code?: string; message?: string }>).data;
      expect(data.code).toBe("INCREASE_ISSUE_FAILED");
      message = data.message ?? "";
    }
    // Increase's own reason reaches the person, not just a generic line.
    expect(message).toContain("HTTP 500");
    expect(message).toContain("boom");
    const rows = await cardsOf(s, me);
    expect(rows.length).toBe(1);
    expect(rows[0].increaseCardId).toBeUndefined();

    const mine = await s.as.query(api.cards.myCard, {});
    expect(mine.cards.length).toBe(1);
    expect(mine.cards[0].linkedToIncrease).toBe(false);
  });

  test("trying again links the SAME row once Increase makes the card", async () => {
    const s = await setupChapter(newT());
    const me = await seedMe(s);
    await seedAccount(s);
    process.env.INCREASE_API_KEY = "prod_key";
    delete process.env.INCREASE_API_BASE;

    mockFetch(null, 500);
    await errorCode(s.as.action(api.cards.createMyCard, {}));
    const [stranded] = await cardsOf(s, me);

    const posts = mockFetch({ id: "card_new", last4: "4242" });
    const card = await s.as.action(api.cards.createMyCard, {});
    expect(posts.length).toBe(1);
    expect(card.id).toBe(stranded._id);
    expect(card.last4).toBe("4242");
    expect(card.linkedToIncrease).toBe(true);

    const rows = await cardsOf(s, me);
    expect(rows.length).toBe(1);
    expect(rows[0].increaseCardId).toBe("card_new");
  });

  test("a linked card is returned as-is, with no second Increase card", async () => {
    const s = await setupChapter(newT());
    const me = await seedMe(s);
    await seedAccount(s);
    process.env.INCREASE_API_KEY = "prod_key";
    delete process.env.INCREASE_API_BASE;

    mockFetch({ id: "card_one", last4: "1111" });
    const first = await s.as.action(api.cards.createMyCard, {});
    const posts = mockFetch({ id: "card_two", last4: "2222" });
    const second = await s.as.action(api.cards.createMyCard, {});
    expect(second.id).toBe(first.id);
    expect(second.last4).toBe("1111");
    expect(posts.length).toBe(0);
    expect((await cardsOf(s, me)).length).toBe(1);
  });
});
