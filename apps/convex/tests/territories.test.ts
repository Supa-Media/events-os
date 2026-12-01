import { describe, expect, test } from "vitest";
import { ConvexError } from "convex/values";
import { AFFORDABILITY_TIERS, launchTemplateTotalCents } from "@events-os/shared";
import { api, internal } from "../_generated/api";
import { RESERVED_TERRITORY_SLUGS } from "../territories";
import { newT, run, setupChapter, type ChapterSetup } from "./setup.helpers";
import { runSeedSeatDefs } from "../migrations/0022_seed_seat_defs";
import { runTerritoriesCutover } from "../migrations/0029_territories_cutover";
import type { Id } from "../_generated/dataModel";

/**
 * Territories (docs/plans/giving-territories.md) — replaces the retired
 * `cityCampaigns.test.ts` coverage:
 *  - `saveTerritory` validation + the central `giving.manage` gate, shadow-
 *    chapter creation, and dual slug uniqueness (territories AND chapters),
 *  - a prospect pledge scoping DIRECTLY to the shadow chapter (donor + the
 *    `invoice.paid` cycle gift too), and the shadow chapter's derived
 *    `backerCount` recompute,
 *  - the `preparePledge` guard (an inactive chapter with no visible, still-
 *    raising territory is NOT_FOUND),
 *  - `setTerritoryStage` launch flips `chapters.isActive` + is terminal,
 *  - migration 0029: seeds the launched New York territory (its only surviving
 *    responsibility post Territories Deploy B — see that migration's module
 *    doc for why its `cityCampaigns` re-scoping logic was retired, not just
 *    left untested),
 *  - public queries are PII-free and read the backer count from the chapter.
 */

/** Link a `people` row to the caller's user + seat them (requires seeded
 *  seatDefs) — copied from `givingPledges.test.ts` per that file's convention. */
async function seatCaller(
  s: ChapterSetup,
  slug: string,
  scope: Id<"chapters"> | "central",
): Promise<void> {
  await run(s.t, async (ctx) => {
    const personId = await ctx.db.insert("people", {
      chapterId: s.chapterId,
      name: "Seated Caller",
      userId: s.userId,
      createdAt: Date.now(),
    });
    const def = await ctx.db
      .query("seatDefs")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .unique();
    if (!def) throw new Error(`${slug} not seeded`);
    await ctx.db.insert("seatAssignments", {
      seatDefId: def._id,
      scope,
      personId,
      createdAt: Date.now(),
    });
  });
}

/** A chapter with the caller seated as development director at central (full
 *  `giving.manage`/`giving.view` over central). */
async function devDirectorSetup(): Promise<ChapterSetup> {
  const t = newT();
  await run(t, (ctx) => runSeedSeatDefs(ctx));
  const s = await setupChapter(t);
  await seatCaller(s, "development_director", "central");
  return s;
}

async function territoryRow(s: ChapterSetup, id: Id<"territories">) {
  return run(s.t, (ctx) => ctx.db.get(id));
}

async function chapterRow(s: ChapterSetup, id: Id<"chapters">) {
  return run(s.t, (ctx) => ctx.db.get(id));
}

/** A published event page (fundraiser or not) on `chapterId` — mirrors the
 *  minimal-row pattern from `historicalBackfill.test.ts`'s `createEvent`. */
async function seedEventPage(
  s: ChapterSetup,
  chapterId: Id<"chapters">,
  opts: {
    name?: string;
    slug: string;
    eventDate: number;
    published?: boolean;
    goalCents?: number;
    revenueCents?: number;
    donationsCents?: number;
    externalGiftsCents?: number;
    status?: "planning" | "cancelled";
    /** Defaults on: an open fundraiser needs a way to give. */
    givingEnabled?: boolean;
  },
): Promise<Id<"eventPages">> {
  return run(s.t, async (ctx) => {
    const now = Date.now();
    const eventTypeId = await ctx.db.insert("eventTypes", {
      chapterId,
      name: "Type",
      slug: `type-${opts.slug}`,
      version: 1,
      createdBy: s.userId,
      createdAt: now,
      updatedAt: now,
    });
    const eventId = await ctx.db.insert("events", {
      chapterId,
      eventTypeId,
      templateVersion: 1,
      name: opts.name ?? "Worship Night",
      eventDate: opts.eventDate,
      status: opts.status ?? "planning",
      createdBy: s.userId,
      createdAt: now,
      updatedAt: now,
    });
    return await ctx.db.insert("eventPages", {
      eventId,
      chapterId,
      slug: opts.slug,
      published: opts.published ?? true,
      goingCount: 0,
      maybeCount: 0,
      notGoingCount: 0,
      ticketsSoldCount: 0,
      revenueCents: opts.revenueCents ?? 0,
      donationsCents: opts.donationsCents,
      externalGiftsCents: opts.externalGiftsCents,
      goalCents: opts.goalCents,
      givingEnabled: opts.givingEnabled ?? true,
      createdBy: s.userId,
      createdAt: now,
      updatedAt: now,
    });
  });
}

// ── saveTerritory ────────────────────────────────────────────────────────────

describe("saveTerritory", () => {
  test("creates a shadow chapter + territory in one mutation", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: false,
    });
    const territory = await territoryRow(s, id);
    expect(territory?.stage).toBe("prospect");
    expect(territory?.launchFundCents).toBe(0);
    expect(territory?.launchFundTargetCents).toBe(launchTemplateTotalCents());
    // The shadow chapter exists, is inactive, and shares the slug.
    const chapter = await chapterRow(s, territory!.chapterId);
    expect(chapter?.isActive).toBe(false);
    expect(chapter?.slug).toBe("queens-ny");
    expect(chapter?.backerCount).toBe(0);
    // Default target = the ladder's lowest fallback rung.
    const lowest = [...AFFORDABILITY_TIERS].sort(
      (a, b) => a.minBackers - b.minBackers,
    )[0];
    expect(territory?.targetBackers).toBe(lowest.minBackers);
  });

  test("share-card image: stores, flags on the public page, serves via storage id, and clears", async () => {
    const s = await devDirectorSetup();
    // convex-test's run ctx provides `storage.store` at runtime, but the
    // mutation-ctx storage type doesn't declare it — cast just for the test.
    const storageId = (await run(s.t, (ctx) =>
      (
        ctx.storage as unknown as {
          store: (b: Blob) => Promise<Id<"_storage">>;
        }
      ).store(new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" })),
    )) as Id<"_storage">;
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Philly",
      region: "PA",
      lat: 39.95,
      lng: -75.16,
      slug: "philly-pa",
      publiclyVisible: true,
      ogImageStorageId: storageId,
    });
    // Public page flags it; the internal serve query returns the id.
    const pub = await s.as.query(api.territories.getPublicTerritory, {
      slug: "philly-pa",
    });
    expect(pub?.hasOgImage).toBe(true);
    const served = await s.t.query(
      internal.territories.getTerritoryOgStorageId,
      { slug: "philly-pa" },
    );
    expect(served).toBe(storageId);
    // Admin row exposes the id + a resolved url.
    const rows = await s.as.query(api.territories.listTerritoriesAdmin, {});
    const row = rows.find((r) => r._id === id);
    expect(row?.ogImageStorageId).toBe(storageId);
    expect(typeof row?.ogImageUrl).toBe("string");
    // An unrelated edit (omitting ogImageStorageId) leaves the card in place.
    await s.as.mutation(api.territories.saveTerritory, {
      territoryId: id,
      name: "Philadelphia",
      region: "PA",
      lat: 39.95,
      lng: -75.16,
      slug: "philly-pa",
      publiclyVisible: true,
    });
    expect(
      await s.t.query(internal.territories.getTerritoryOgStorageId, {
        slug: "philly-pa",
      }),
    ).toBe(storageId);
    // Passing null clears it.
    await s.as.mutation(api.territories.saveTerritory, {
      territoryId: id,
      name: "Philadelphia",
      region: "PA",
      lat: 39.95,
      lng: -75.16,
      slug: "philly-pa",
      publiclyVisible: true,
      ogImageStorageId: null,
    });
    const pub2 = await s.as.query(api.territories.getPublicTerritory, {
      slug: "philly-pa",
    });
    expect(pub2?.hasOgImage).toBe(false);
  });

  test("dual slug uniqueness: rejects a slug taken by another territory OR a chapter", async () => {
    const s = await devDirectorSetup();
    await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: false,
    });
    // Same slug as the first territory (and its shadow chapter).
    await expect(
      s.as.mutation(api.territories.saveTerritory, {
        name: "Queens Two",
        region: "NY",
        lat: 40.73,
        lng: -73.79,
        slug: "queens-ny",
        publiclyVisible: false,
      }),
    ).rejects.toBeInstanceOf(ConvexError);

    // A slug taken by a pre-existing REAL chapter is rejected too.
    await run(s.t, (ctx) =>
      ctx.db.insert("chapters", {
        name: "Brooklyn",
        slug: "brooklyn-ny",
        isActive: true,
        createdAt: Date.now(),
      }),
    );
    await expect(
      s.as.mutation(api.territories.saveTerritory, {
        name: "Brooklyn",
        region: "NY",
        lat: 40.6782,
        lng: -73.9442,
        slug: "brooklyn-ny",
        publiclyVisible: false,
      }),
    ).rejects.toBeInstanceOf(ConvexError);
  });

  test("rejects a slug reserved for a static /give route", async () => {
    const s = await devDirectorSetup();
    // `how-it-works` is the money-model page (give-redesign-v3 §C4) and `og` is
    // the already-live share-card sub-route — a territory at either slug would
    // silently shadow a real page, since `http.ts` dispatches `/give/<segment>`
    // as a territory slug.
    for (const slug of ["how-it-works", "og"]) {
      await expect(
        s.as.mutation(api.territories.saveTerritory, {
          name: "Shadowy",
          region: "NY",
          lat: 40.7282,
          lng: -73.7949,
          slug,
          publiclyVisible: true,
        }),
      ).rejects.toBeInstanceOf(ConvexError);
    }
    // Every reserved segment is rejected, not just the two spelled out above.
    for (const slug of RESERVED_TERRITORY_SLUGS) {
      await expect(
        s.as.mutation(api.territories.saveTerritory, {
          name: "Shadowy",
          region: "NY",
          lat: 40.7282,
          lng: -73.7949,
          slug,
          publiclyVisible: true,
        }),
      ).rejects.toBeInstanceOf(ConvexError);
    }
    // A normal slug in the same shape still saves — the guard is a list, not a
    // pattern that happens to catch hyphenated names.
    await expect(
      s.as.mutation(api.territories.saveTerritory, {
        name: "How It Works, NY",
        region: "NY",
        lat: 40.7282,
        lng: -73.7949,
        slug: "how-it-works-ny",
        publiclyVisible: true,
      }),
    ).resolves.toBeDefined();
  });

  test("rejects an invalid slug and out-of-range lat/lng", async () => {
    const s = await devDirectorSetup();
    await expect(
      s.as.mutation(api.territories.saveTerritory, {
        name: "Nope",
        region: "XX",
        lat: 40,
        lng: -73,
        slug: "Queens NY!",
        publiclyVisible: false,
      }),
    ).rejects.toBeInstanceOf(ConvexError);
    await expect(
      s.as.mutation(api.territories.saveTerritory, {
        name: "Nope",
        region: "XX",
        lat: 95,
        lng: -73,
        slug: "nope",
        publiclyVisible: false,
      }),
    ).rejects.toBeInstanceOf(ConvexError);
  });

  test("edit patches territory fields + the chapter name on rename", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: false,
    });
    const before = await territoryRow(s, id);
    await s.as.mutation(api.territories.saveTerritory, {
      territoryId: id,
      name: "Queens Renamed",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const after = await territoryRow(s, id);
    expect(after?.name).toBe("Queens Renamed");
    expect(after?.publiclyVisible).toBe(true);
    const chapter = await chapterRow(s, before!.chapterId);
    expect(chapter?.name).toBe("Queens Renamed");
  });

  test("gating: a chapter admin is rejected; a central dev director passes", async () => {
    const t = newT();
    await run(t, (ctx) => runSeedSeatDefs(ctx));
    const s = await setupChapter(t);
    await expect(
      s.as.mutation(api.territories.saveTerritory, {
        name: "Queens",
        region: "NY",
        lat: 40.7282,
        lng: -73.7949,
        slug: "queens-ny",
        publiclyVisible: false,
      }),
    ).rejects.toBeInstanceOf(ConvexError);
    await expect(
      s.as.query(api.territories.listTerritoriesAdmin, {}),
    ).rejects.toBeInstanceOf(ConvexError);

    // A chapter-scope giving seat still isn't enough — the map is central-only.
    await seatCaller(s, "chapter_director", s.chapterId);
    await expect(
      s.as.mutation(api.territories.saveTerritory, {
        name: "Queens",
        region: "NY",
        lat: 40.7282,
        lng: -73.7949,
        slug: "queens-ny",
        publiclyVisible: false,
      }),
    ).rejects.toBeInstanceOf(ConvexError);

    await seatCaller(s, "development_director", "central");
    await expect(
      s.as.mutation(api.territories.saveTerritory, {
        name: "Queens",
        region: "NY",
        lat: 40.7282,
        lng: -73.7949,
        slug: "queens-ny",
        publiclyVisible: false,
      }),
    ).resolves.toBeDefined();
  });
});

// ── setTerritoryStage ──────────────────────────────────────────────────────

describe("setTerritoryStage", () => {
  test("launching flips the shadow chapter live, stamps launchedAt, and is terminal", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const territory = await territoryRow(s, id);
    expect((await chapterRow(s, territory!.chapterId))?.isActive).toBe(false);

    await s.as.mutation(api.territories.setTerritoryStage, {
      territoryId: id,
      stage: "launched",
    });
    const launched = await territoryRow(s, id);
    expect(launched?.stage).toBe("launched");
    expect(typeof launched?.launchedAt).toBe("number");
    expect((await chapterRow(s, territory!.chapterId))?.isActive).toBe(true);

    // Terminal — no going back.
    await expect(
      s.as.mutation(api.territories.setTerritoryStage, {
        territoryId: id,
        stage: "prospect",
      }),
    ).rejects.toBeInstanceOf(ConvexError);
  });

  test("prospect ⇄ raising are free moves", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    await s.as.mutation(api.territories.setTerritoryStage, {
      territoryId: id,
      stage: "raising",
    });
    expect((await territoryRow(s, id))?.stage).toBe("raising");
    expect((await chapterRow(s, (await territoryRow(s, id))!.chapterId))?.isActive).toBe(
      false,
    );
  });
});

// ── preparePledge → shadow chapter scoping + the guard ───────────────────────

describe("preparePledge (territory-backed)", () => {
  test("a prospect pledge scopes the pledge, donor, and cycle gift to the shadow chapter", async () => {
    const s = await devDirectorSetup();
    const territoryId = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const territory = await territoryRow(s, territoryId);
    const chapterId = territory!.chapterId;

    const prepared = await s.t.mutation(internal.givingPledges.preparePledge, {
      chapterId,
      amountCents: 5000,
      name: "Queens Backer",
      email: "backer@example.com",
    });
    const pledge = await run(s.t, (ctx) =>
      ctx.db.get(prepared.pledgeId as Id<"pledges">),
    );
    expect(pledge?.scope).toBe(chapterId);
    const donor = await run(s.t, (ctx) => ctx.db.get(pledge!.donorId));
    expect(donor?.scope).toBe(chapterId);
    expect(donor?.source).toBe("map");
    expect(prepared.territorySlug).toBe("queens-ny");

    // Activate + a paid cycle → one gift, scoped to the shadow chapter.
    await s.t.mutation(internal.givingPledges.activatePledgeFromCheckout, {
      pledgeId: String(prepared.pledgeId),
      stripeSubscriptionId: "sub_q1",
    });
    await s.t.mutation(internal.givingPledges.recordPledgeInvoice, {
      subscriptionId: "sub_q1",
      invoiceId: "inv_q1",
      amountPaidCents: 5000,
    });
    const gift = await run(s.t, (ctx) =>
      ctx.db
        .query("gifts")
        .withIndex("by_pledge", (q) => q.eq("pledgeId", pledge!._id))
        .first(),
    );
    expect(gift?.scope).toBe(chapterId);
    // The shadow chapter's derived backerCount recomputed to 1.
    expect((await chapterRow(s, chapterId))?.backerCount).toBe(1);
  });

  test("$50 counts, $20 doesn't; cancel decrements the shadow chapter's backerCount", async () => {
    const s = await devDirectorSetup();
    const territoryId = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const chapterId = (await territoryRow(s, territoryId))!.chapterId;

    async function prepareAndActivate(
      amountCents: number,
      sub: string,
      email: string,
    ) {
      const prepared = await s.t.mutation(internal.givingPledges.preparePledge, {
        chapterId,
        amountCents,
        name: "B " + sub,
        email,
      });
      await s.t.mutation(internal.givingPledges.activatePledgeFromCheckout, {
        pledgeId: String(prepared.pledgeId),
        stripeSubscriptionId: sub,
      });
    }

    await prepareAndActivate(5000, "sub_a", "a@example.com");
    expect((await chapterRow(s, chapterId))?.backerCount).toBe(1);
    await prepareAndActivate(2000, "sub_b", "b@example.com"); // below unit
    expect((await chapterRow(s, chapterId))?.backerCount).toBe(1);
    await prepareAndActivate(5000, "sub_c", "c@example.com");
    expect((await chapterRow(s, chapterId))?.backerCount).toBe(2);

    await s.t.mutation(internal.givingPledges.cancelPledgeSubscription, {
      subscriptionId: "sub_c",
    });
    expect((await chapterRow(s, chapterId))?.backerCount).toBe(1);
  });

  test("guard: an inactive chapter with no visible/raising territory is rejected", async () => {
    const s = await devDirectorSetup();
    // A bare inactive chapter, no territory.
    const bare = await run(s.t, (ctx) =>
      ctx.db.insert("chapters", {
        name: "Ghost",
        slug: "ghost",
        isActive: false,
        backerCount: 0,
        createdAt: Date.now(),
      }),
    );
    await expect(
      s.t.mutation(internal.givingPledges.preparePledge, {
        chapterId: bare,
        amountCents: 5000,
        name: "X",
        email: "x@example.com",
      }),
    ).rejects.toThrow();

    // A HIDDEN territory's shadow chapter is not backable either.
    const hiddenId = await s.as.mutation(api.territories.saveTerritory, {
      name: "Hidden",
      region: "NY",
      lat: 40.7,
      lng: -73.8,
      slug: "hidden-ny",
      publiclyVisible: false,
    });
    const hiddenChapter = (await territoryRow(s, hiddenId))!.chapterId;
    await expect(
      s.t.mutation(internal.givingPledges.preparePledge, {
        chapterId: hiddenChapter,
        amountCents: 5000,
        name: "X",
        email: "x@example.com",
      }),
    ).rejects.toThrow();
  });

  test("a live (active) chapter backer is a direct signup (source manual)", async () => {
    const s = await devDirectorSetup();
    const prepared = await s.t.mutation(internal.givingPledges.preparePledge, {
      chapterId: s.chapterId, // setupChapter's chapter is active
      amountCents: 5000,
      name: "Direct Backer",
      email: "direct@example.com",
    });
    const pledge = await run(s.t, (ctx) =>
      ctx.db.get(prepared.pledgeId as Id<"pledges">),
    );
    expect(pledge?.scope).toBe(s.chapterId);
    const donor = await run(s.t, (ctx) => ctx.db.get(pledge!.donorId));
    expect(donor?.source).toBe("manual");
  });
});

// ── resolveTerritoryForCheckout ──────────────────────────────────────────────

describe("resolveTerritoryForCheckout", () => {
  test("resolves a visible territory to its chapter; null for hidden/unknown", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const chapterId = (await territoryRow(s, id))!.chapterId;
    const resolved = await run(s.t, (ctx) =>
      ctx.runQuery(internal.territories.resolveTerritoryForCheckout, {
        slug: "queens-ny",
      }),
    );
    expect(resolved).toEqual({ chapterId });

    await s.as.mutation(api.territories.saveTerritory, {
      name: "Hidden",
      region: "NY",
      lat: 40.7,
      lng: -73.8,
      slug: "hidden-ny",
      publiclyVisible: false,
    });
    expect(
      await run(s.t, (ctx) =>
        ctx.runQuery(internal.territories.resolveTerritoryForCheckout, {
          slug: "hidden-ny",
        }),
      ),
    ).toBeNull();
    expect(
      await run(s.t, (ctx) =>
        ctx.runQuery(internal.territories.resolveTerritoryForCheckout, {
          slug: "does-not-exist",
        }),
      ),
    ).toBeNull();
  });
});

// ── Public reads ─────────────────────────────────────────────────────────────

describe("public territory reads", () => {
  test("getPublicMapData: only visible territories, only aggregates, count from chapter", async () => {
    const s = await devDirectorSetup();
    const visibleId = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    await s.as.mutation(api.territories.saveTerritory, {
      name: "Hidden",
      region: "NY",
      lat: 40.7,
      lng: -73.8,
      slug: "hidden-ny",
      publiclyVisible: false,
    });
    // The backer count comes from the linked chapter, not the territory.
    const chapterId = (await territoryRow(s, visibleId))!.chapterId;
    await run(s.t, (ctx) => ctx.db.patch(chapterId, { backerCount: 9 }));

    const rows = await s.t.query(api.territories.getPublicMapData, {});
    expect(rows).toHaveLength(1);
    expect(rows[0].slug).toBe("queens-ny");
    expect(rows[0].backerCount).toBe(9);
    expect(Object.keys(rows[0]).sort()).toEqual(
      [
        "backerCount",
        "lat",
        "lng",
        "name",
        "region",
        "slug",
        "stage",
        "targetBackers",
      ].sort(),
    );
  });

  test("getPublicTerritory: null for hidden/unknown; milestone ladder + next milestone", async () => {
    const s = await devDirectorSetup();
    // Configure a ladder so we don't depend on the fallback constants.
    await run(s.t, async (ctx) => {
      const now = Date.now();
      await ctx.db.insert("backerMilestones", {
        minBackers: 5,
        label: "WWS",
        commitment: "Worship With Strangers, monthly",
        sortOrder: 0,
        updatedAt: now,
      });
      await ctx.db.insert("backerMilestones", {
        minBackers: 10,
        label: "+Eden",
        commitment: "Eden",
        sortOrder: 1,
        updatedAt: now,
      });
    });
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
      targetBackers: 20,
    });
    const chapterId = (await territoryRow(s, id))!.chapterId;
    await run(s.t, (ctx) => ctx.db.patch(chapterId, { backerCount: 6 }));

    const data = await s.t.query(api.territories.getPublicTerritory, {
      slug: "queens-ny",
    });
    expect(data).not.toBeNull();
    expect(data!.backerCount).toBe(6);
    expect(data!.milestones.map((m) => m.minBackers)).toEqual([5, 10]);
    expect(data!.nextMilestone?.minBackers).toBe(10);

    await s.as.mutation(api.territories.saveTerritory, {
      name: "Hidden",
      region: "NY",
      lat: 40.7,
      lng: -73.8,
      slug: "hidden-ny",
      publiclyVisible: false,
    });
    expect(
      await s.t.query(api.territories.getPublicTerritory, { slug: "hidden-ny" }),
    ).toBeNull();
  });

  test("getPublicTerritory: fundraisers surfaces a published future goal event, soonest first", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const chapterId = (await territoryRow(s, id))!.chapterId;
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;

    // A published, future fundraiser with a goal — should appear.
    await seedEventPage(s, chapterId, {
      name: "Eden Fundraiser",
      slug: "eden-fundraiser",
      eventDate: now + 10 * day,
      published: true,
      goalCents: 100000,
      revenueCents: 5000,
      donationsCents: 3000,
      externalGiftsCents: 2000,
    });
    // A sooner published fundraiser with a goal — should sort first.
    await seedEventPage(s, chapterId, {
      name: "Love Thy Neighbor Fundraiser",
      slug: "ltn-fundraiser",
      eventDate: now + 3 * day,
      published: true,
      goalCents: 50000,
      revenueCents: 1000,
    });

    const data = await s.t.query(api.territories.getPublicTerritory, {
      slug: "queens-ny",
    });
    expect(data!.fundraisers).toHaveLength(2);
    expect(data!.fundraisers.map((f) => f.slug)).toEqual([
      "ltn-fundraiser",
      "eden-fundraiser",
    ]);
    const eden = data!.fundraisers.find((f) => f.slug === "eden-fundraiser")!;
    expect(eden.goalCents).toBe(100000);
    // raisedCents mirrors the RSVP page's progress bar exactly: revenue +
    // on-page giving + externally-attached gifts.
    expect(eden.raisedCents).toBe(5000 + 3000 + 2000);
    expect(eden.name).toBe("Eden Fundraiser");
    expect(typeof eden.startDate).toBe("number");
    // A future fundraiser is "open", and 10k of a 100k goal is not met.
    expect(eden.state).toBe("open");
    expect(eden.goalMet).toBe(false);
  });

  test("getPublicTerritory: a cancelled event, or an open one taking no money, is not a fundraiser", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Brooklyn",
      region: "NY",
      lat: 40.65,
      lng: -73.95,
      slug: "brooklyn-ny",
      publiclyVisible: true,
    });
    const chapterId = (await territoryRow(s, id))!.chapterId;
    const day = 24 * 60 * 60 * 1000;
    await seedEventPage(s, chapterId, {
      slug: "cancelled-show",
      eventDate: Date.now() + 4 * day,
      goalCents: 150000,
      status: "cancelled",
    });
    await seedEventPage(s, chapterId, {
      slug: "giving-off",
      eventDate: Date.now() + 5 * day,
      goalCents: 150000,
      givingEnabled: false,
    });
    await seedEventPage(s, chapterId, {
      slug: "real-one",
      eventDate: Date.now() + 6 * day,
      goalCents: 150000,
    });
    const data = await s.t.query(api.territories.getPublicTerritory, {
      slug: "brooklyn-ny",
    });
    expect(data!.fundraisers.map((f) => f.slug)).toEqual(["real-one"]);
  });

  test("getPublicTerritory: fundraisers keeps finished ones, open first then most-recent-finished (C3/D9)", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const chapterId = (await territoryRow(s, id))!.chapterId;
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;

    // Two open, out of order on purpose — the soonest must lead.
    await seedEventPage(s, chapterId, {
      name: "Eden Fundraiser",
      slug: "open-later",
      eventDate: now + 20 * day,
      goalCents: 100000,
      revenueCents: 1000,
    });
    await seedEventPage(s, chapterId, {
      name: "Love Thy Neighbor",
      slug: "open-sooner",
      eventDate: now + 2 * day,
      goalCents: 100000,
      revenueCents: 1000,
    });
    // Two finished within the month — the MOST RECENT must lead, and the
    // older one trail.
    await seedEventPage(s, chapterId, {
      name: "Block Party",
      slug: "finished-recent",
      eventDate: now - 3 * day,
      goalCents: 100000,
      revenueCents: 1000,
    });
    await seedEventPage(s, chapterId, {
      name: "Pathway Ball",
      slug: "finished-old",
      eventDate: now - 20 * day,
      goalCents: 100000,
      revenueCents: 1000,
    });
    // Finished more than a month ago: off the page entirely.
    await seedEventPage(s, chapterId, {
      name: "Field Day",
      slug: "finished-stale",
      eventDate: now - 90 * day,
      goalCents: 100000,
      revenueCents: 1000,
    });

    const data = await s.t.query(api.territories.getPublicTerritory, {
      slug: "queens-ny",
    });
    // Open block first (soonest→latest), then the finished block
    // (most-recent→oldest). A past fundraiser no longer vanishes: "we did the
    // Pathway Ball" is the chapter's proof it is real (D9).
    expect(data!.fundraisers.map((f) => f.slug)).toEqual([
      "open-sooner",
      "open-later",
      "finished-recent",
      "finished-old",
    ]);
    expect(data!.fundraisers.map((f) => f.state)).toEqual([
      "open",
      "open",
      "finished",
      "finished",
    ]);
  });

  test("getPublicTerritory: goalMet is true once raised meets the goal, and a met goal still ships (D9)", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const chapterId = (await territoryRow(s, id))!.chapterId;
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;

    // Finished and OVER goal — D9 says it stays on the page and stays giveable,
    // so it must still be returned; `goalMet` is a badge, never a filter.
    await seedEventPage(s, chapterId, {
      name: "Pathway Ball",
      slug: "over-goal",
      eventDate: now - 10 * day,
      goalCents: 50000,
      revenueCents: 40000,
      donationsCents: 15000,
    });
    // Finished and EXACTLY at goal — the boundary is `>=`, so this is met too.
    await seedEventPage(s, chapterId, {
      name: "Block Party",
      slug: "exact-goal",
      eventDate: now - 20 * day,
      goalCents: 50000,
      revenueCents: 50000,
    });
    // Finished and one cent short — not met.
    await seedEventPage(s, chapterId, {
      name: "Bake Sale",
      slug: "under-goal",
      eventDate: now - 25 * day,
      goalCents: 50000,
      revenueCents: 49999,
    });

    const data = await s.t.query(api.territories.getPublicTerritory, {
      slug: "queens-ny",
    });
    const byslug = new Map(data!.fundraisers.map((f) => [f.slug, f]));
    expect(byslug.get("over-goal")!.goalMet).toBe(true);
    expect(byslug.get("over-goal")!.raisedCents).toBe(55000);
    expect(byslug.get("exact-goal")!.goalMet).toBe(true);
    expect(byslug.get("under-goal")!.goalMet).toBe(false);
    // All three survive — nothing drops out for having hit its number.
    expect(data!.fundraisers).toHaveLength(3);
  });

  test("getPublicTerritory: fundraisers caps at 8, spending the budget on open before finished", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const chapterId = (await territoryRow(s, id))!.chapterId;
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;

    // 6 open + 6 finished = 12 candidates for 8 slots.
    for (let i = 1; i <= 6; i++) {
      await seedEventPage(s, chapterId, {
        name: `Open ${i}`,
        slug: `open-${i}`,
        eventDate: now + i * day,
        goalCents: 10000,
        revenueCents: 100,
      });
      await seedEventPage(s, chapterId, {
        name: `Finished ${i}`,
        slug: `finished-${i}`,
        eventDate: now - i * day,
        goalCents: 10000,
        revenueCents: 100,
      });
    }

    const data = await s.t.query(api.territories.getPublicTerritory, {
      slug: "queens-ny",
    });
    expect(data!.fundraisers).toHaveLength(8);
    // All 6 open ones make it (they are served first), then the 2 most recent
    // finished ones fill the remainder — history is what gets truncated.
    expect(data!.fundraisers.map((f) => f.slug)).toEqual([
      "open-1",
      "open-2",
      "open-3",
      "open-4",
      "open-5",
      "open-6",
      "finished-1",
      "finished-2",
    ]);

    // With 9 open fundraisers the cap is spent entirely on open, and the
    // finished block is squeezed out completely.
    for (let i = 7; i <= 9; i++) {
      await seedEventPage(s, chapterId, {
        name: `Open ${i}`,
        slug: `open-${i}`,
        eventDate: now + i * day,
        goalCents: 10000,
        revenueCents: 100,
      });
    }
    const data2 = await s.t.query(api.territories.getPublicTerritory, {
      slug: "queens-ny",
    });
    expect(data2!.fundraisers).toHaveLength(8);
    expect(data2!.fundraisers.every((f) => f.state === "open")).toBe(true);
  });

  test("getPublicTerritory: fundraisers excludes unpublished and goal-less events in BOTH directions", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const chapterId = (await territoryRow(s, id))!.chapterId;
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;

    // No goal set — never a fundraiser, whichever side of "now" it sits on. A
    // gathering without a money goal has nothing for a giver to put money
    // toward, so it is not evidence of fundraising either.
    await seedEventPage(s, chapterId, {
      slug: "future-no-goal",
      eventDate: now + 5 * day,
      published: true,
    });
    await seedEventPage(s, chapterId, {
      slug: "past-no-goal",
      eventDate: now - 5 * day,
      published: true,
    });
    // A zero goal is the same as no goal.
    await seedEventPage(s, chapterId, {
      slug: "past-zero-goal",
      eventDate: now - 6 * day,
      published: true,
      goalCents: 0,
    });
    // Unpublished drafts stay private in both directions — keeping past
    // fundraisers must not leak a page nobody ever published.
    await seedEventPage(s, chapterId, {
      slug: "future-unpublished",
      eventDate: now + 5 * day,
      published: false,
      goalCents: 20000,
    });
    await seedEventPage(s, chapterId, {
      slug: "past-unpublished",
      eventDate: now - 5 * day,
      published: false,
      goalCents: 20000,
    });

    const data = await s.t.query(api.territories.getPublicTerritory, {
      slug: "queens-ny",
    });
    expect(data!.fundraisers).toEqual([]);
  });

  test("getPublicTerritory: sponsorshipCount counts only committed/active sponsorships scoped to this chapter", async () => {
    const s = await devDirectorSetup();
    const id = await s.as.mutation(api.territories.saveTerritory, {
      name: "Queens",
      region: "NY",
      lat: 40.7282,
      lng: -73.7949,
      slug: "queens-ny",
      publiclyVisible: true,
    });
    const chapterId = (await territoryRow(s, id))!.chapterId;

    expect(
      (await s.t.query(api.territories.getPublicTerritory, {
        slug: "queens-ny",
      }))!.sponsorshipCount,
    ).toBe(0);

    await run(s.t, async (ctx) => {
      const now = Date.now();
      const pkgId = await ctx.db.insert("sponsorPackages", {
        name: "LTN Gold",
        tierRank: 1,
        audience: "church",
        pricing: { kind: "annual", amountCents: 500000 },
        scope: { kind: "annual" },
        benefits: ["Logo on flyers"],
        commitments: ["Stage mention"],
        active: true,
        createdAt: now,
        updatedAt: now,
        updatedBy: s.userId,
      });
      // A donor scoped to THIS chapter, committed — counts.
      const chapterDonorId = await ctx.db.insert("donors", {
        scope: chapterId,
        kind: "church",
        name: "Queens Church",
        status: "active",
        lifetimeCents: 0,
        giftCount: 0,
        createdAt: now,
      });
      await ctx.db.insert("sponsorships", {
        donorId: chapterDonorId,
        packageId: pkgId,
        status: "committed",
        createdAt: now,
        updatedAt: now,
      });
      // A donor scoped to THIS chapter, but only prospect — doesn't count.
      const prospectDonorId = await ctx.db.insert("donors", {
        scope: chapterId,
        kind: "business",
        name: "Queens Biz",
        status: "active",
        lifetimeCents: 0,
        giftCount: 0,
        createdAt: now,
      });
      await ctx.db.insert("sponsorships", {
        donorId: prospectDonorId,
        packageId: pkgId,
        status: "prospect",
        createdAt: now,
        updatedAt: now,
      });
      // A central-scoped donor, active — doesn't count for THIS chapter.
      const centralDonorId = await ctx.db.insert("donors", {
        scope: "central",
        kind: "foundation",
        name: "National Foundation",
        status: "active",
        lifetimeCents: 0,
        giftCount: 0,
        createdAt: now,
      });
      await ctx.db.insert("sponsorships", {
        donorId: centralDonorId,
        packageId: pkgId,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    });

    const data = await s.t.query(api.territories.getPublicTerritory, {
      slug: "queens-ny",
    });
    expect(data!.sponsorshipCount).toBe(1);
  });
});

// ── Migration 0029 ───────────────────────────────────────────────────────────
//
// The `cityCampaigns` re-scoping coverage this block used to carry (a
// campaign + its map donor/pledge/gift moving onto a shadow chapter with
// rollup deltas netting to zero; a non-map donor's pledge re-scoping while the
// donor itself stays central) tested migration 0029's parts (b)-(d). Those
// parts were removed in Territories Deploy B once `cityCampaigns` +
// `pledges.cityCampaignId` left the schema for good (0029 already ran to
// completion in prod before that deploy) — see the module doc atop
// `migrations/0029_territories_cutover.ts`. What's left below is part (a),
// New York seeding, which never depended on `cityCampaigns`.

describe("0029 territories cutover", () => {
  test("seeds a launched New York territory linked to the new-york chapter", async () => {
    const s = await devDirectorSetup();
    const nyChapterId = await run(s.t, (ctx) =>
      ctx.db.insert("chapters", {
        name: "The New York Chapter",
        slug: "new-york",
        isActive: true,
        backerCount: 12,
        createdAt: Date.now(),
      }),
    );
    const result = await run(s.t, (ctx) => runTerritoriesCutover(ctx));
    expect(result.nySeeded).toBe(true);
    const territory = await run(s.t, (ctx) =>
      ctx.db
        .query("territories")
        .withIndex("by_chapter", (q) => q.eq("chapterId", nyChapterId))
        .unique(),
    );
    expect(territory?.stage).toBe("launched");
    expect(territory?.slug).toBe("new-york");
    expect(territory?.publiclyVisible).toBe(true);
    // Public read shows the chapter's live count.
    const data = await s.t.query(api.territories.getPublicTerritory, {
      slug: "new-york",
    });
    expect(data!.backerCount).toBe(12);
  });
});
