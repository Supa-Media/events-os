import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import { newT, run, setupChapter, type ChapterSetup } from "./setup.helpers";
import type { Id } from "../_generated/dataModel";
import { parseGiftCodeLines } from "../lib/backerGifts";
import { renderBackerGiftEmail } from "../lib/backerGiftEmail";
import { renderBackerWelcomeEmail } from "../lib/backerWelcomeEmail";
import { hashSessionToken } from "../lib/backerAccess";

/**
 * THE BACKER THANK-YOU GIFT — a pool of pre-made Shopify codes, one per backer.
 * What this suite holds down:
 *  1. A code is earned on the FIRST PAID MONTH at the backer unit, not before,
 *     and never twice for one person.
 *  2. An empty pool is not an error: the backer waits, and the desk's press
 *     reaches them later — existing backers included.
 *  3. Only a portal admin can see or load the codes; they are worth money.
 */

const SUPERUSER = "seyi@publicworship.life";

async function seedCodes(s: ChapterSetup, codes: string[]): Promise<void> {
  await run(s.t, async (ctx) => {
    for (const code of codes) {
      await ctx.db.insert("backerGiftCodes", { code, importedAt: Date.now() });
    }
  });
}

async function codeRows(s: ChapterSetup) {
  return run(s.t, (ctx) => ctx.db.query("backerGiftCodes").collect());
}

async function scheduledNames(s: ChapterSetup): Promise<string[]> {
  const rows = await run(s.t, (ctx) =>
    ctx.db.system.query("_scheduled_functions").collect(),
  );
  return rows.map((r) => r.name);
}

/** A Stripe pledge taken through checkout and `invoices` paid months. */
async function stripeBacker(
  s: ChapterSetup,
  email: string,
  amountCents: number,
  invoices: number,
): Promise<Id<"pledges">> {
  const prepared = await s.t.mutation(internal.givingPledges.preparePledge, {
    chapterId: s.chapterId,
    amountCents,
    // A distinct name per backer: donor matching falls back to the name, and
    // a shared one would merge two test backers into one donor.
    name: `Backer ${email}`,
    email,
  });
  const pledgeId = prepared.pledgeId as Id<"pledges">;
  const sub = `sub_${email}`;
  await s.t.mutation(internal.givingPledges.activatePledgeFromCheckout, {
    pledgeId: String(pledgeId),
    stripeCustomerId: `cus_${email}`,
    stripeSubscriptionId: sub,
  });
  for (let i = 1; i <= invoices; i++) {
    await s.t.mutation(internal.givingPledges.recordPledgeInvoice, {
      subscriptionId: sub,
      invoiceId: `in_${email}_${i}`,
      amountPaidCents: amountCents,
    });
  }
  return pledgeId;
}

/** A backer brought in by import — paid elsewhere, no Stripe gifts here. */
async function importedBacker(
  s: ChapterSetup,
  email: string | null,
  name = "Ida Imported",
): Promise<void> {
  await run(s.t, async (ctx) => {
    const donorId = await ctx.db.insert("donors", {
      scope: s.chapterId,
      kind: "individual",
      name,
      ...(email ? { email } : {}),
      status: "active",
      lifetimeCents: 5000,
      giftCount: 1,
      source: "manual",
      createdAt: Date.now(),
    });
    await ctx.db.insert("pledges", {
      donorId,
      scope: s.chapterId,
      amountCents: 5000,
      status: "active",
      origin: "imported",
      startedAt: Date.now(),
      createdAt: Date.now(),
    });
  });
}

describe("parseGiftCodeLines", () => {
  test("reads a CSV export: header skipped, repeats collapsed, optional shipping column", () => {
    expect(
      parseGiftCodeLines("code\nPWB-AAAA-1111\n\npwb-aaaa-1111\nPWB-BBBB-2222,SHIP-2222\n"),
    ).toEqual([
      { code: "PWB-AAAA-1111" },
      { code: "PWB-BBBB-2222", shippingCode: "SHIP-2222" },
    ]);
  });

  test("refuses anything that isn't a code, naming the line", () => {
    expect(() => parseGiftCodeLines("PWB-AAAA-1111\nnot a code")).toThrow(/Line 2/);
    expect(() => parseGiftCodeLines("A1B2,C3D4,E5F6")).toThrow(/Line 1/);
  });
});

describe("the live path: first paid month", () => {
  test("a backer's first paid month assigns one code and emails it; later months don't", async () => {
    const t = newT();
    const s = await setupChapter(t);
    await seedCodes(s, ["PWB-AAAA-1111", "PWB-BBBB-2222"]);

    await stripeBacker(s, "ada@example.com", 5000, 2);

    const assigned = (await codeRows(s)).filter((r) => r.assignedAt !== undefined);
    expect(assigned).toHaveLength(1);
    expect(assigned[0].assignedEmail).toBe("ada@example.com");
    const sends = (await scheduledNames(s)).filter((n) =>
      n.endsWith("sendBackerGiftEmail"),
    );
    expect(sends).toHaveLength(1);
  });

  test("checkout alone earns nothing — the code waits for money", async () => {
    const t = newT();
    const s = await setupChapter(t);
    await seedCodes(s, ["PWB-AAAA-1111"]);
    await stripeBacker(s, "ada@example.com", 5000, 0);
    expect((await codeRows(s))[0].assignedAt).toBeUndefined();
  });

  test("a giver below the backer unit gets no code", async () => {
    const t = newT();
    const s = await setupChapter(t);
    await seedCodes(s, ["PWB-AAAA-1111"]);
    await stripeBacker(s, "small@example.com", 1000, 1);
    expect((await codeRows(s))[0].assignedAt).toBeUndefined();
  });

  test("an empty pool is not an error — the payment still records", async () => {
    const t = newT();
    const s = await setupChapter(t);
    const pledgeId = await stripeBacker(s, "ada@example.com", 5000, 1);
    const gifts = await run(s.t, (ctx) =>
      ctx.db
        .query("gifts")
        .withIndex("by_pledge", (q) => q.eq("pledgeId", pledgeId))
        .collect(),
    );
    expect(gifts).toHaveLength(1);
  });
});

describe("the desk", () => {
  test("only a portal admin can see or load codes", async () => {
    const t = newT();
    const s = await setupChapter(t); // an ordinary chapter admin, no giving seat
    await expect(s.as.query(api.backerGifts.giftCodeSummary, {})).rejects.toThrow();
    await expect(
      s.as.mutation(api.backerGifts.importGiftCodes, { text: "PWB-AAAA-1111" }),
    ).rejects.toThrow();
  });

  test("importing twice is harmless", async () => {
    const t = newT();
    const s = await setupChapter(t, { email: SUPERUSER });
    const first = await s.as.mutation(api.backerGifts.importGiftCodes, {
      text: "code\nPWB-AAAA-1111\nPWB-BBBB-2222",
    });
    expect(first).toEqual({ added: 2, skipped: 0 });
    const second = await s.as.mutation(api.backerGifts.importGiftCodes, {
      text: "PWB-BBBB-2222\nPWB-CCCC-3333",
    });
    expect(second).toEqual({ added: 1, skipped: 1 });
    const summary = await s.as.query(api.backerGifts.giftCodeSummary, {});
    expect(summary.available).toBe(3);
  });

  test("existing backers wait for the press, get one each, and a second press gives nothing", async () => {
    const t = newT();
    const s = await setupChapter(t, { email: SUPERUSER });
    // Became a backer while the pool was empty.
    await stripeBacker(s, "early@example.com", 5000, 1);
    // Imported from before the portal existed.
    await importedBacker(s, "ida@example.com");
    // Checked out but hasn't paid yet: not waiting.
    await stripeBacker(s, "unpaid@example.com", 5000, 0);

    await s.as.mutation(api.backerGifts.importGiftCodes, {
      text: "PWB-AAAA-1111\nPWB-BBBB-2222\nPWB-CCCC-3333",
    });
    const before = await s.as.query(api.backerGifts.giftCodeSummary, {});
    expect(before.waiting.map((w) => w.email).sort()).toEqual([
      "early@example.com",
      "ida@example.com",
    ]);
    // The unpaid one isn't dropped silently: it's listed, with why.
    expect(before.blocked.map((b) => b.reason)).toEqual(["unpaid"]);

    const pressed = await s.as.mutation(api.backerGifts.giveCodesToWaitingBackers, {});
    expect(pressed).toEqual({ given: 2, stillWaiting: 0 });
    const again = await s.as.mutation(api.backerGifts.giveCodesToWaitingBackers, {});
    expect(again).toEqual({ given: 0, stillWaiting: 0 });

    const after = await s.as.query(api.backerGifts.giftCodeSummary, {});
    expect(after.available).toBe(1);
    expect(after.assigned).toHaveLength(2);
  });

  test("a short pool gives what it has and leaves the rest waiting", async () => {
    const t = newT();
    const s = await setupChapter(t, { email: SUPERUSER });
    await importedBacker(s, "one@example.com");
    await importedBacker(s, "two@example.com");
    await seedCodes(s, ["PWB-AAAA-1111"]);
    const pressed = await s.as.mutation(api.backerGifts.giveCodesToWaitingBackers, {});
    expect(pressed).toEqual({ given: 1, stillWaiting: 1 });
  });
});

describe("the email is sent once", () => {
  test("the claim stamps once, so a retry can't mail a code twice", async () => {
    const t = newT();
    const s = await setupChapter(t);
    await seedCodes(s, ["PWB-AAAA-1111"]);
    const codeId = (await codeRows(s))[0]._id;
    expect(await t.mutation(internal.backerGifts.claimGiftEmail, { codeId })).toBe(true);
    expect(await t.mutation(internal.backerGifts.claimGiftEmail, { codeId })).toBe(false);
  });

  test("the copy carries the code, escaped, and both codes when shipping has its own", () => {
    const single = renderBackerGiftEmail({
      firstName: "Ada <b>",
      code: "PWB-AAAA-1111",
      shippingCode: null,
      shopUrl: "https://shop.example.com",
      portalUrl: "https://publicworship.life/backer",
    });
    expect(single.html).toContain("PWB-AAAA-1111");
    expect(single.html).toContain("Ada &lt;b&gt;");
    expect(single.html).toContain("https://shop.example.com");
    const both = renderBackerGiftEmail({
      firstName: "Ada",
      code: "PWB-AAAA-1111",
      shippingCode: "SHIP-1111",
      shopUrl: null,
      portalUrl: "https://publicworship.life/backer",
    });
    expect(both.html).toContain("SHIP-1111");
    expect(both.html).toContain("Enter both codes");
  });
});

describe("the portal shows a backer their own code", () => {
  test("portalPayload carries the gift", async () => {
    const t = newT();
    const s = await setupChapter(t);
    await seedCodes(s, ["PWB-AAAA-1111"]);
    await stripeBacker(s, "ada@example.com", 5000, 1);
    await run(s.t, (ctx) =>
      ctx.db.insert("backerPortalSessions", {
        tokenHash: hashSessionToken("tok_ada"),
        email: "ada@example.com",
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
      }),
    );
    const view = await t.query(internal.backerPortal.portalPayload, {
      token: "tok_ada",
    });
    expect(view.gift?.code).toBe("PWB-AAAA-1111");
  });
});

describe("the store link is a desk setting", () => {
  test("only an https link is accepted; an empty string clears it", async () => {
    const t = newT();
    const s = await setupChapter(t, { email: SUPERUSER });
    await expect(
      s.as.mutation(api.backerGifts.setGiftShopUrl, { shopUrl: "http://shop.example.com" }),
    ).rejects.toThrow(/https/);
    await s.as.mutation(api.backerGifts.setGiftShopUrl, {
      shopUrl: " https://shop.example.com ",
    });
    expect((await s.as.query(api.backerGifts.giftCodeSummary, {})).shopUrl).toBe(
      "https://shop.example.com",
    );
    await s.as.mutation(api.backerGifts.setGiftShopUrl, { shopUrl: "" });
    expect((await s.as.query(api.backerGifts.giftCodeSummary, {})).shopUrl).toBeNull();
  });

  test("a non-admin can't change it", async () => {
    const t = newT();
    const s = await setupChapter(t);
    await expect(
      s.as.mutation(api.backerGifts.setGiftShopUrl, { shopUrl: "https://shop.example.com" }),
    ).rejects.toThrow();
  });
});

describe("the welcome email carries the code", () => {
  test("the welcome claims the code, so the separate gift email stays quiet", async () => {
    const t = newT();
    const s = await setupChapter(t);
    await seedCodes(s, ["PWB-AAAA-1111"]);
    const pledgeId = await stripeBacker(s, "ada@example.com", 5000, 1);

    const payload = await t.query(internal.givingPledges.getBackerWelcomePayload, {
      pledgeId,
    });
    expect(payload?.gift?.code).toBe("PWB-AAAA-1111");

    await t.action(internal.givingPledges.sendBackerWelcomeEmail, { pledgeId });
    const [row] = await codeRows(s);
    expect(row.emailedAt).toBeGreaterThan(0);
    const stamped = row.emailedAt;

    // The held gift email finds it already sent.
    await t.action(internal.backerGifts.sendBackerGiftEmail, { codeId: row._id });
    expect((await codeRows(s))[0].emailedAt).toBe(stamped);
    // And a later welcome payload no longer offers it.
    const after = await t.query(internal.givingPledges.getBackerWelcomePayload, {
      pledgeId,
    });
    expect(after?.gift).toBeNull();
  });

  test("the live path holds the gift email so the welcome can go first", async () => {
    const t = newT();
    const s = await setupChapter(t);
    await seedCodes(s, ["PWB-AAAA-1111"]);
    const before = Date.now();
    await stripeBacker(s, "ada@example.com", 5000, 1);
    const jobs = await run(s.t, (ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    const gift = jobs.find((j) => j.name.endsWith("sendBackerGiftEmail"));
    expect(gift?.scheduledTime).toBeGreaterThanOrEqual(before + 4 * 60_000);
  });

  test("the welcome copy shows the code only when there is one", () => {
    const base = {
      name: "Ada",
      monthlyCents: 5000,
      chapterName: "New York",
      isBacker: true,
      givePageUrl: null,
      portalUrl: "https://publicworship.life/backer",
    };
    const withGift = renderBackerWelcomeEmail({
      ...base,
      gift: { code: "PWB-AAAA-1111", shippingCode: null, shopUrl: "https://shop.example.com" },
    });
    expect(withGift.html).toContain("A thank-you gift");
    expect(withGift.html).toContain("PWB-AAAA-1111");
    expect(withGift.html).toContain("https://shop.example.com");
    const without = renderBackerWelcomeEmail(base);
    expect(without.html).not.toContain("A thank-you gift");
  });
});

describe("every current backer is accounted for", () => {
  test("a backer with no email is listed as blocked, not silently left out", async () => {
    const t = newT();
    const s = await setupChapter(t, { email: SUPERUSER });
    await importedBacker(s, "ida@example.com");
    await importedBacker(s, null, "Segun NoEmail");
    const summary = await s.as.query(api.backerGifts.giftCodeSummary, {});
    expect(summary.waiting.map((w) => w.email)).toEqual(["ida@example.com"]);
    expect(summary.blocked).toEqual([
      expect.objectContaining({ name: "Segun NoEmail", reason: "no_email" }),
    ]);
  });

  test("a donor with no email uses the email of the roster person it's linked to", async () => {
    const t = newT();
    const s = await setupChapter(t, { email: SUPERUSER });
    await run(s.t, async (ctx) => {
      const personId = await ctx.db.insert("people", {
        chapterId: s.chapterId,
        name: "Segun Linked",
        email: "Segun@Example.com",
        isTeamMember: false,
        createdAt: Date.now(),
      });
      const donorId = await ctx.db.insert("donors", {
        scope: s.chapterId,
        kind: "individual",
        name: "Segun Linked",
        personId,
        status: "active",
        lifetimeCents: 5000,
        giftCount: 1,
        source: "manual",
        createdAt: Date.now(),
      });
      await ctx.db.insert("pledges", {
        donorId,
        scope: s.chapterId,
        amountCents: 5000,
        status: "active",
        origin: "imported",
        startedAt: Date.now(),
        createdAt: Date.now(),
      });
    });
    const summary = await s.as.query(api.backerGifts.giftCodeSummary, {});
    expect(summary.waiting.map((w) => w.email)).toEqual(["segun@example.com"]);
    expect(summary.blocked).toEqual([]);
  });

  test("someone paid in one city and unpaid in another is waiting, not blocked", async () => {
    const t = newT();
    const s = await setupChapter(t, { email: SUPERUSER });
    await importedBacker(s, "two@example.com");
    // The same person also has a Stripe pledge in another city, unpaid so far.
    await run(s.t, async (ctx) => {
      const other = await ctx.db.insert("chapters", {
        name: "Denver",
        isActive: true,
        createdAt: Date.now(),
      });
      const donorId = await ctx.db.insert("donors", {
        scope: other,
        kind: "individual",
        name: "Two Cities",
        email: "two@example.com",
        status: "active",
        lifetimeCents: 0,
        giftCount: 0,
        source: "manual",
        createdAt: Date.now(),
      });
      await ctx.db.insert("pledges", {
        donorId,
        scope: other,
        amountCents: 5000,
        status: "active",
        origin: "stripe",
        startedAt: Date.now(),
        createdAt: Date.now(),
      });
    });
    const summary = await s.as.query(api.backerGifts.giftCodeSummary, {});
    expect(summary.waiting.map((w) => w.email)).toEqual(["two@example.com"]);
    expect(summary.blocked).toEqual([]);
  });
});

describe("who sees the Gift codes button", () => {
  test("a portal admin, on any lens; an ordinary chapter admin doesn't", async () => {
    const t = newT();
    const admin = await setupChapter(t, { email: SUPERUSER });
    expect(await admin.as.query(api.backerGifts.canManageGiftCodes, {})).toBe(true);
    const other = await setupChapter(t, { email: "lead@publicworship.life" });
    expect(await other.as.query(api.backerGifts.canManageGiftCodes, {})).toBe(false);
  });
});
