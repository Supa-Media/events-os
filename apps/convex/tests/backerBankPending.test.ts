import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import { newT, run, setupChapter } from "./setup.helpers";
import type { Id } from "../_generated/dataModel";
import { renderBankPendingEmail } from "../lib/backerPortalEmails";
import { monthlyGiveFormHtml } from "../lib/givePageSections";

/**
 * A backer paying by BANK DEBIT finishes checkout days before the money moves
 * (AJ, 2026-12-01). They must hear from us, the city page must show them as
 * clearing, and they still only COUNT (and earn a gift code) once paid.
 */
describe("bank-debit backers", () => {
  test("told it's on its way, shown as clearing, counted once paid", async () => {
    const t = newT();
    const s = await setupChapter(t);
    await run(t, async (ctx) => {
      await ctx.db.patch(s.chapterId, { slug: "new-york", backerCount: 0 });
      await ctx.db.insert("territories", {
        chapterId: s.chapterId,
        name: "New York",
        region: "US-EAST",
        lat: 40.7,
        lng: -73.9,
        slug: "new-york",
        stage: "launched",
        targetBackers: 20,
        publiclyVisible: true,
        launchFundCents: 0,
        launchFundTargetCents: 0,
        createdAt: Date.now(),
        createdBy: s.userId,
        updatedAt: Date.now(),
      });
    });
    const prepared = await t.mutation(internal.givingPledges.preparePledge, {
      chapterId: s.chapterId,
      amountCents: 5000,
      name: "AJ Backer",
      email: "aj@example.com",
    });
    const pledgeId = prepared.pledgeId as Id<"pledges">;

    const marked = await t.mutation(
      internal.backerBankPending.markPledgeBankPending,
      {
        pledgeId: String(pledgeId),
        stripeCustomerId: "cus_aj",
        stripeSubscriptionId: "sub_aj",
      },
    );
    expect(marked).toBe(true);
    // A redelivered event changes nothing and sends nothing more.
    expect(
      await t.mutation(internal.backerBankPending.markPledgeBankPending, {
        pledgeId: String(pledgeId),
      }),
    ).toBe(false);

    const pledge = await run(t, (ctx) => ctx.db.get(pledgeId));
    expect(pledge?.status).toBe("incomplete");
    expect(pledge?.bankPendingAt).toBeTypeOf("number");
    expect(pledge?.stripeSubscriptionId).toBe("sub_aj");

    const scheduled = await run(t, (ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(
      scheduled.filter((r) => r.name.includes("sendBankPendingEmail")),
    ).toHaveLength(1);

    let page = await t.query(api.territories.getPublicTerritory, {
      slug: "new-york",
    });
    expect(page?.backerCount).toBe(0);
    expect(page?.clearingBackers).toBe(1);

    // The debit clears: invoice.paid resolves the linked subscription directly.
    await t.mutation(internal.givingPledges.recordPledgeInvoice, {
      subscriptionId: "sub_aj",
      invoiceId: "in_aj_1",
      amountPaidCents: 5000,
    });
    page = await t.query(api.territories.getPublicTerritory, {
      slug: "new-york",
    });
    expect(page?.backerCount).toBe(1);
    expect(page?.clearingBackers).toBe(0);
  });

  test("desk exception counts a bank backer now and sends nothing", async () => {
    const t = newT();
    const s = await setupChapter(t);
    const prepared = await t.mutation(internal.givingPledges.preparePledge, {
      chapterId: s.chapterId,
      amountCents: 5000,
      name: "AJ Backer",
      email: "aj@example.com",
    });
    const pledgeId = prepared.pledgeId as Id<"pledges">;
    // Only a bank backer qualifies.
    expect(
      await t.mutation(internal.backerBankPending.countBankBackerNow, {
        pledgeId,
        note: "desk exception",
      }),
    ).toBe(false);
    await t.mutation(internal.backerBankPending.markPledgeBankPending, {
      pledgeId: String(pledgeId),
    });
    expect(
      await t.mutation(internal.backerBankPending.countBankBackerNow, {
        pledgeId,
        note: "desk exception",
      }),
    ).toBe(true);
    const chapter = await run(t, (ctx) => ctx.db.get(s.chapterId));
    expect(chapter?.backerCount).toBe(1);
    const pledge = await run(t, (ctx) => ctx.db.get(pledgeId));
    expect(pledge?.status).toBe("active");
    expect(pledge?.announcedAt).toBeUndefined();

    // …and the desk can hand them their code today, once.
    await run(t, (ctx) =>
      ctx.db.insert("backerGiftCodes", { code: "PW-ONE", importedAt: Date.now() }),
    );
    expect(
      await t.mutation(internal.backerBankPending.giveGiftCodeNow, { pledgeId }),
    ).toBe(true);
    expect(
      await t.mutation(internal.backerBankPending.giveGiftCodeNow, { pledgeId }),
    ).toBe(false);
    const codes = await run(t, (ctx) => ctx.db.query("backerGiftCodes").collect());
    expect(codes[0].assignedEmail).toBe("aj@example.com");
  });

  test("the email links the portal and promises the code, never a reply", () => {
    const { subject, html } = renderBankPendingEmail({
      firstName: "AJ",
      monthlyCents: 5000,
      chapterName: "New York",
      isBacker: true,
      portalUrl: "https://publicworship.life/backer",
    });
    expect(subject).toContain("New York");
    expect(html).toContain("https://publicworship.life/backer");
    expect(html).toContain("gift code");
    expect(html.toLowerCase()).not.toContain("reply");
  });

  test("the backing form says a card counts right away and a bank takes days", () => {
    const html = monthlyGiveFormHtml([5000]);
    expect(html).toContain("counts you as a backer right away");
    expect(html).toContain("2&ndash;4 business days");
  });
});
