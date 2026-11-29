/**
 * Academy — server-side quiz grading (right/wrong/partial, best-score
 * retention, passedAt only on perfect), slug validation, the sequential quiz
 * lock, tenant isolation, the training-event capstones (three of them:
 * sequential gates incl. capstone→capstone, idempotent start per capstone,
 * the per-capstone 5-run cap, quest self-heal, persisted passes via
 * syncCapstone, the optional bonus never counting), the platform training
 * templates' protections (hidden from list, no direct events, no edits,
 * squatter slugs), and the operational exclusions (events.list / current /
 * dashboard.summary / org.workload / reminder collection must never see
 * training events).
 */
import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import {
  ACADEMY_CAPSTONE_SECTIONS,
  ACADEMY_COURSES,
  ACADEMY_INTERACTIVE_KINDS,
  ACADEMY_REQUIRED_SECTION_COUNT,
  ACADEMY_SECTIONS,
  ACADEMY_SECTION_COUNT,
  ACADEMY_TRAINING_TEMPLATES,
  defaultStatusOptions,
  getAcademySection,
  previousModuleInCourse,
  type ModuleKey,
} from "@events-os/shared";
import { newT, run, setupChapter, type ChapterSetup } from "./setup.helpers";

const SECTION_1 = ACADEMY_SECTIONS[0];
const SECTION_2 = ACADEMY_SECTIONS[1];
// Curriculum order: join-an-event, birthday party, the optional worship
// bonus, then the three role capstones (comms / event / logistics lead).
// The suite leans on that order — the assertion below pins it.
const [
  CAPSTONE_JOIN,
  CAPSTONE_PARTY,
  CAPSTONE_BONUS,
  CAPSTONE_COMMS,
  CAPSTONE_EVENT_LEAD,
  CAPSTONE_LOGISTICS,
] = ACADEMY_CAPSTONE_SECTIONS;
const DAY = 24 * 60 * 60 * 1000;

/** A module's terminal status, from the SAME source production's quest-done
 *  rule reads (defaultStatusOptions + isComplete) — no hand-kept mirror. */
function terminalStatusFor(module: string): string {
  const terminal = defaultStatusOptions(module as ModuleKey)?.find(
    (o) => o.isComplete === true,
  );
  if (!terminal) throw new Error(`no terminal status for module ${module}`);
  return terminal.value;
}

/** The all-correct answer vector for a section's quiz. */
function correctAnswers(slug: string): number[] {
  const section = ACADEMY_SECTIONS.find((s) => s.slug === slug)!;
  return section.quiz.map((q) => q.answerIndex);
}

/** The all-wrong answer vector (any index that isn't the right one). */
function wrongAnswers(slug: string): number[] {
  const section = ACADEMY_SECTIONS.find((s) => s.slug === slug)!;
  return section.quiz.map((q) => (q.answerIndex === 0 ? 1 : 0));
}

type LearnerSetup = ChapterSetup & { personId: Id<"people"> };

/**
 * setupChapter + a roster person linked to the user. markRead/submitQuiz
 * resolve the caller's person READ-ONLY now (no more auto-create/claim), so
 * every Academy flow starts from a real roster row.
 */
async function setupLearner(
  t: ReturnType<typeof newT>,
  opts: { email?: string; chapterName?: string; name?: string } = {},
): Promise<LearnerSetup> {
  const s = await setupChapter(t, opts);
  const personId = await run(t, (ctx) =>
    ctx.db.insert("people", {
      chapterId: s.chapterId,
      name: opts.name ?? "Casey Learner",
      email: s.email,
      userId: s.userId,
      isTeamMember: true,
      createdAt: Date.now(),
    }),
  );
  return { ...s, personId };
}

/**
 * Pass every quiz section (unlocks being-an-owner → the first capstone).
 * Submits in PER-COURSE order: a module's quiz unlocks off its course
 * predecessor, and comms-lead's teaching order (tab-crew-duties → tab-comms)
 * is INVERTED relative to curriculum order (tab-comms sits earlier globally),
 * so iterating ACADEMY_SECTIONS would hit tab-comms before its predecessor is
 * passed and trip QUIZ_LOCKED. Walking courses in moduleSlugs order can't.
 */
async function passAllQuizzes(s: LearnerSetup) {
  for (const course of ACADEMY_COURSES) {
    for (const slug of course.moduleSlugs) {
      const section = ACADEMY_SECTIONS.find((x) => x.slug === slug)!;
      if (section.quiz.length === 0) continue;
      await s.as.mutation(api.academy.submitQuiz, {
        sectionSlug: slug,
        answers: correctAnswers(slug),
      });
    }
  }
}

/** Mark every quest row of an event terminal for its module. */
async function completeAllQuests(s: ChapterSetup, eventId: Id<"events">) {
  await run(s.t, async (ctx) => {
    const items = await ctx.db
      .query("eventItems")
      .withIndex("by_event", (q) => q.eq("eventId", eventId))
      .collect();
    for (const it of items) {
      if (!it.title.startsWith("Quest:")) continue;
      await ctx.db.patch(it._id, {
        status: terminalStatusFor(it.module),
      });
    }
  });
}

/** A learner with quizzes passed and the FIRST capstone's sandbox started. */
async function setupTrainee(): Promise<LearnerSetup & { eventId: Id<"events"> }> {
  const s = await setupLearner(newT());
  await passAllQuizzes(s);
  const { eventId } = await s.as.mutation(api.academy.startTraining, {
    capstoneSlug: CAPSTONE_JOIN.slug,
  });
  return { ...s, eventId };
}

/** Start one capstone's sandbox and terminalize every quest row. */
async function completeCapstone(s: LearnerSetup, capstoneSlug: string) {
  const { eventId } = await s.as.mutation(api.academy.startTraining, {
    capstoneSlug,
  });
  await completeAllQuests(s, eventId);
  return eventId;
}

/** The three role capstones (each gated only on its course's quizzes). */
const ROLE_CAPSTONES = [CAPSTONE_COMMS, CAPSTONE_EVENT_LEAD, CAPSTONE_LOGISTICS];

/** The person's stored progress row for a capstone, or null. */
async function capstoneRow(s: LearnerSetup, slug: string) {
  return await run(s.t, async (ctx) => {
    const rows = await ctx.db
      .query("academyProgress")
      .withIndex("by_chapter_and_person", (q) =>
        q.eq("chapterId", s.chapterId).eq("personId", s.personId),
      )
      .collect();
    return rows.find((r) => r.sectionSlug === slug) ?? null;
  });
}

/** The chapter's platform templates, keyed by platformKey. */
async function platformTemplates(s: ChapterSetup) {
  return await run(s.t, async (ctx) =>
    (
      await ctx.db
        .query("eventTypes")
        .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
        .collect()
    ).filter((et) => et.isPlatform === true),
  );
}

describe("curriculum content", () => {
  test("one hundred seventeen ordered sections; six capstones; one optional bonus", () => {
    // 79 + 5 (the "Leading a project" course: works-defining-a-project,
    // works-planning-the-work, works-the-project-budget,
    // works-tracking-and-escalating, works-finishing-well — all required,
    // none capstones) + 12 (the Development stream, F-6: dev-giving-vocabulary
    // through dev-prospect-cities-and-map — all required, none capstones)
    // + 1 (the gifts-ledger PR: dev-gifts-ledger-and-audit, appended into the
    // donor-stewardship course — required, not a capstone)
    // + 1 (the Supplies ⇄ Inventory unification: keeping-inventory, inserted
    // after tab-supplies in the logistics-lead course — required, not a
    // capstone) + 5 (the /collaborate fold-in:
    // music-inviting-a-collaborator into producing-and-artistry, plus the
    // four modules of the new collaborating-on-a-release course — all
    // required, none capstones).
    // + 1 (finance-transfers-and-payouts, slotted into the treasurer course
    // after finance-reconcile-grid — required, not a capstone).
    // + 1 (finance-receipt-exceptions, inserted into the finances-for-everyone
    // course after finance-card-and-receipts — required, not a capstone. Its
    // own lesson rather than a rule bolted onto the card lesson: receipt
    // exceptions carry new vocabulary (reason axis, attestation,
    // evidence-vs-receipt, the second approver) and change a money rule. See
    // `docs/plans/receipt-exceptions.md`.)
    // − 1 (finance-transfers-and-payouts, 2026-09-01, removed from the
    // treasurer course, which drops to three modules. It carried the
    // payout-is-not-a-transfer rule and nothing else teaches it; see the
    // tombstone at the top of `streams/finances.ts`.)
    // − 1 (foundations-data-export, 2026-09-01, removed from the how-we-work
    // course. It taught `data.export`, a power only six director-level seats
    // hold, but how-we-work is on every role path — so it was shown to every
    // teammate to explain a screen most of them can never open. The feature
    // is unchanged; only the lesson is gone.)
    // + 1 (finance-coding-your-charges, inserted into the finances-for-everyone
    // course after finance-receipt-exceptions — required, not a capstone. The
    // cardholder's half of transaction coding: the what/why/who record a
    // second person approves, the 15-HEAD meal-names threshold, why attendee
    // names never publish, and the 60-day accountable-plan clock that turns an
    // uncoded charge into money you owe back. Placed one past
    // `finance-card-and-receipts` so it can lean on the exception vocabulary
    // rather than re-teach it. See `docs/plans/transaction-coding.md` phase 2.)
    // + 1 (finance-publishing-the-books, 2026-08-11, appended to the shared
    // chapter-money-model course — required, not a capstone. The public
    // finances page: published means FROZEN (fixing a transaction afterwards
    // does not fix the page), corrections publish as dated revisions beside
    // the original, gaps are disclosed rather than hidden, and publishing is
    // a separate seat power from reconciling. Lands in the shared foundation
    // course because it has two audiences — the Treasurer who prepares a
    // month and the ED/FM/CD who publishes it. See
    // `docs/plans/public-ledger.md`.)
    // + 1 (finance-three-tracks, 2026-08-12, inserted into the
    // finances-for-everyone course BETWEEN finance-stewardship and
    // finance-card-and-receipts — required, not a capstone. The founders'
    // spending policy, and the only finance lesson that runs BEFORE the money
    // leaves: name the budget, check there's room, then decide green (spend,
    // tell the budget's owner) / yellow (get a yes FIRST) / red (don't — it
    // comes back as a personal charge). Deliberately has no product mechanism
    // behind it; the founders were explicit that the tracks are taught and
    // reinforced in meetings rather than enforced in software.)
    // + 2 (finance-paying-a-contractor + finance-contractor-tax-and-privacy,
    // 2026-08-14, inserted directly after finance-reimbursements-and-flags so
    // the two money-out flows are taught back to back — both required. The
    // first teaches the distinction that causes the real errors (a
    // reimbursement pays back a receipt and is not income; a contractor
    // payment buys work, is substantiated by the AGREEMENT, and IS reportable
    // income), the two entry points into one queue, and the rule that editing
    // an agreed term voids the contractor's acceptance. The second teaches the
    // W-9 — who may open it, that every view is logged, and that it is
    // destroyed four years on — and what publishes: the work, the amount, the
    // date and the category, with "Contractor payment" standing in for the
    // name we deliberately never publish.)
    // + 1 (dev-public-gift-wall, 2026-08-14, appended to the donor-stewardship
    // course after dev-gifts-ledger-and-audit — required, not a capstone. The
    // /give redesign v3 (docs/plans/give-redesign-v3.md D6/D7/D10) inverted the
    // public wall's rule: it used to show only gifts whose giver opted in AND
    // typed a name; it now shows EVERY settled gift, anonymous by default, with
    // consent gating only the name/message attribution — on a city page that is
    // now search-indexable. That is a privacy rule staff are asked about out
    // loud ("take my name off"), and it has a real staff surface behind it
    // (Giving → Wall, central `giving.manage` take down / restore), so it is
    // taught rather than left to be inferred. Placed right after the gifts
    // ledger so the private record is taught before its public echo.)
    // + 1 (dev-backer-portal, 2026-08-14, inserted into the-backer-model
    // course between dev-backer-lifecycle and dev-givebutter-migration —
    // required. Backers now sign into a page of their own, which is a real
    // user-facing surface the development team gets asked about out loud: how
    // somebody signs in (an email code, no account, and a donor with no email
    // on file therefore can't), what they can change themselves (card and
    // cancellation on Stripe; the AMOUNT is ours because Stripe's page can't
    // hold a minimum, so a backer can't quietly drop below the $50 that makes
    // them one), that a declined card now emails the backer instead of only
    // flipping a status, and where the line falls between "your own record is
    // always yours" and the backer-only view of the org.)
    // + 1 (dev-partner-portal, 2026-08-20, appended to the
    // sponsorships-and-partnerships course after dev-church-partnerships —
    // required. A sponsor now reads, signs, and PAYS an agreement on a page of
    // their own, and three things about it are asked out loud and get answered
    // wrong by guessing: that editing a signed term clears the signature and
    // asks the partner to sign again; that in-kind credit reduces what they
    // owe WITHOUT also being recorded as a gift; and that a large partnership
    // settles by bank transfer because the fee is capped at $5 where a card's
    // ~3% is not — $101.80 of a $3,500 spot. Each is a money or evidence rule,
    // not a UI detail.)
    // + 1 (mgmt-the-front-door, 2026-08-23, inserted into the growing-the-team
    // course between mgmt-empower-first and mgmt-the-interview — required, not
    // a capstone. The five-step process the surrounding lessons teach did not
    // change; where it LIVES did. There is now a public careers page, one
    // application form behind it, and a Hiring desk carrying the stages — and
    // three rules that used to be discipline are now refusals the product
    // makes: a placement needs two people's rubric reviews, a not-now needs a
    // revisit date, and no file closes without a recorded reason. Placed
    // immediately after the pipeline overview so a reader meets the door
    // before the interview that happens behind it.)
    // + 1 (mktg-the-desk, 2026-08-28, appended to the Marketing & Media stream
    // and added to the brand-and-voice course — required, not a capstone.
    // Marketing got a desk: the homepage's copy and impact numbers, the
    // Important Links cards and where the automatic event cards land, and the
    // mailing list. Two things in it are taught rather than left to be
    // inferred, because both are wrong-by-guessing. First, site copy is live
    // the moment it saves — no approval, no deploy, and therefore nobody
    // downstream to catch a typo. Second, and the reason this is a lesson at
    // all: an opt-out the org set and an unsubscribe the PERSON set render as
    // the same greyed-out row and are not the same thing. Only the first is
    // ours to reverse, and a team that re-adds a spam complainer costs the
    // whole org its deliverability.)
    // + 1 (mktg-the-library-and-the-blog, 2026-08-28, appended after
    // mktg-the-desk and added to brand-and-voice — required, not a capstone.
    // The Designs and Blog tabs. Two rules that are governance rather than
    // product and are therefore taught: reading the brand kit is ungated on
    // purpose (a volunteer making a flyer needs the hex code), and writing a
    // post is a different permission from publishing one — because a headline
    // is a sentence and a post is an argument published under the org's name.)
    // + 1 (works-goals-and-work, 2026-10-02, appended last in its own `goals`
    // course under the Works theme — required, not a capstone. The Goals
    // page's one rule: a key result is the score and never holds tasks; the
    // work lives in a project, event, template row, duty or seat.)
    // + 1 (dev-backer-gift, 2026-11-29, inserted into the-backer-model
    // course after dev-backer-portal — required. Every backer now gets a
    // one-time Shopify code for a free item on their first paid month, and the
    // desk keeps the code pool full and hands codes to waiting backers.)
    expect(ACADEMY_SECTION_COUNT).toBe(117);
    expect(ACADEMY_SECTIONS.map((s) => s.order)).toEqual(
      Array.from({ length: 117 }, (_v, i) => i + 1),
    );
    // The optional bonus is excluded from the trained denominator.
    expect(ACADEMY_REQUIRED_SECTION_COUNT).toBe(116);
    expect(ACADEMY_CAPSTONE_SECTIONS).toHaveLength(6);
    // The suite leans on this order — pin it.
    expect(CAPSTONE_JOIN.capstone!.kind).toBe("join_event");
    expect(CAPSTONE_PARTY.capstone!.kind).toBe("birthday_party");
    expect(CAPSTONE_BONUS.capstone!.kind).toBe("worship_event");
    expect(CAPSTONE_COMMS.capstone!.kind).toBe("comms_lead");
    expect(CAPSTONE_EVENT_LEAD.capstone!.kind).toBe("event_lead");
    expect(CAPSTONE_LOGISTICS.capstone!.kind).toBe("logistics_lead");
    // Only the worship bonus is optional.
    expect(ACADEMY_SECTIONS.filter((s) => s.optional === true)).toEqual([
      CAPSTONE_BONUS,
    ]);
    // Every capstone kind has a training-template key.
    for (const c of ACADEMY_CAPSTONE_SECTIONS) {
      expect(
        ACADEMY_TRAINING_TEMPLATES[c.capstone!.kind].templateKey,
      ).toBeTruthy();
    }
  });

  test("every quiz question is well-formed; capstones have no quiz", () => {
    for (const s of ACADEMY_SECTIONS) {
      if (s.capstone) {
        expect(s.quiz).toHaveLength(0);
        continue;
      }
      expect(s.quiz.length).toBeGreaterThanOrEqual(3);
      expect(s.quiz.length).toBeLessThanOrEqual(5);
      for (const q of s.quiz) {
        expect(q.options.length).toBeGreaterThanOrEqual(3);
        expect(q.options.length).toBeLessThanOrEqual(4);
        expect(q.answerIndex).toBeGreaterThanOrEqual(0);
        expect(q.answerIndex).toBeLessThan(q.options.length);
        expect(q.explanation.length).toBeGreaterThan(0);
      }
    }
  });

  test("every article is authored as designed, well-formed blocks", () => {
    const interactive = new Set<string>(ACADEMY_INTERACTIVE_KINDS);
    for (const s of ACADEMY_SECTIONS) {
      expect(s.blocks.length).toBeGreaterThan(0);
      // Every section anchors on at least one principle card or field story.
      expect(
        s.blocks.some((b) => b.kind === "rule" || b.kind === "story"),
      ).toBe(true);
      // Table blocks are rectangular: every row matches its header count.
      for (const b of s.blocks) {
        if (b.kind === "table") {
          expect(b.headers.length).toBeGreaterThan(1);
          for (const row of b.rows) {
            expect(row).toHaveLength(b.headers.length);
          }
        }
        if (b.kind === "try_status") {
          // The terminal value must be reachable by cycling the options —
          // and never the STARTING option, or the widget would show its
          // success caption before the learner taps anything.
          expect(b.options.map((o) => o.value)).toContain(b.terminal);
          expect(b.options[0]?.value).not.toBe(b.terminal);
        }
      }
      // Every teaching section practices hands-on: ≥1 interactive block.
      if (!s.capstone) {
        expect(s.blocks.some((b) => interactive.has(b.kind))).toBe(true);
      }
    }
  });
});

describe("quiz grading", () => {
  test("perfect attempt: full score, passed, per-question results", async () => {
    const s = await setupLearner(newT());
    const res = await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: SECTION_1.slug,
      answers: correctAnswers(SECTION_1.slug),
    });
    expect(res.total).toBe(SECTION_1.quiz.length);
    expect(res.score).toBe(res.total);
    expect(res.passed).toBe(true);
    expect(res.results).toHaveLength(res.total);
    for (const r of res.results) {
      expect(r.correct).toBe(true);
      expect(r.explanation.length).toBeGreaterThan(0);
    }

    const progress = await s.as.query(api.academy.myProgress, {});
    const row = progress.sections.find((x) => x.slug === SECTION_1.slug)!;
    expect(row.passed).toBe(true);
    expect(row.passedAt).not.toBeNull();
    expect(row.quizBestScore).toBe(res.total);
    expect(progress.completed).toBe(1);
    expect(progress.total).toBe(ACADEMY_REQUIRED_SECTION_COUNT);
  });

  test("partial attempt: correct count graded server-side, no pass", async () => {
    const s = await setupLearner(newT());
    const answers = correctAnswers(SECTION_1.slug);
    answers[0] = answers[0] === 0 ? 1 : 0; // break exactly one
    const res = await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: SECTION_1.slug,
      answers,
    });
    expect(res.score).toBe(res.total - 1);
    expect(res.passed).toBe(false);
    expect(res.results[0].correct).toBe(false);
    expect(res.results.slice(1).every((r) => r.correct)).toBe(true);

    const progress = await s.as.query(api.academy.myProgress, {});
    const row = progress.sections.find((x) => x.slug === SECTION_1.slug)!;
    expect(row.passed).toBe(false);
    expect(row.passedAt).toBeNull();
    expect(row.quizBestScore).toBe(res.total - 1);
  });

  test("retakes keep the best score; passedAt only on a perfect run", async () => {
    const s = await setupLearner(newT());
    // Good-but-imperfect first…
    const good = correctAnswers(SECTION_1.slug);
    good[0] = good[0] === 0 ? 1 : 0;
    await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: SECTION_1.slug,
      answers: good,
    });
    // …then a terrible retake: best score must NOT regress.
    await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: SECTION_1.slug,
      answers: wrongAnswers(SECTION_1.slug),
    });
    let progress = await s.as.query(api.academy.myProgress, {});
    let row = progress.sections.find((x) => x.slug === SECTION_1.slug)!;
    expect(row.quizBestScore).toBe(SECTION_1.quiz.length - 1);
    expect(row.passed).toBe(false);

    // A perfect retake finally passes.
    await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: SECTION_1.slug,
      answers: correctAnswers(SECTION_1.slug),
    });
    progress = await s.as.query(api.academy.myProgress, {});
    row = progress.sections.find((x) => x.slug === SECTION_1.slug)!;
    expect(row.quizBestScore).toBe(SECTION_1.quiz.length);
    expect(row.passed).toBe(true);
  });

  test("validation: unknown slug, wrong answer count, capstones have no quiz", async () => {
    const s = await setupLearner(newT());
    await expect(
      s.as.mutation(api.academy.submitQuiz, {
        sectionSlug: "not-a-section",
        answers: [0],
      }),
    ).rejects.toThrow(/not an Academy section/);
    await expect(
      s.as.mutation(api.academy.markRead, { sectionSlug: "not-a-section" }),
    ).rejects.toThrow(/not an Academy section/);
    await expect(
      s.as.mutation(api.academy.submitQuiz, {
        sectionSlug: SECTION_1.slug,
        answers: [0],
      }),
    ).rejects.toThrow(/Expected \d+ answers/);
    await expect(
      s.as.mutation(api.academy.submitQuiz, {
        sectionSlug: CAPSTONE_JOIN.slug,
        answers: [],
      }),
    ).rejects.toThrow(/training event/);
    // Capstone-only mutations reject non-capstone slugs.
    await expect(
      s.as.mutation(api.academy.startTraining, {
        capstoneSlug: SECTION_1.slug,
      }),
    ).rejects.toThrow(/not a capstone/);
    await expect(
      s.as.mutation(api.academy.syncCapstone, {
        capstoneSlug: SECTION_1.slug,
      }),
    ).rejects.toThrow(/not a capstone/);
  });

  test("within a course, module 2 is locked until module 1 passes (fundamentals)", async () => {
    // This test is specifically about the "chapter-os-fundamentals" course
    // chain, so it uses those literal slugs rather than SECTION_1/SECTION_2
    // (which are just the first two sections of whatever course leads the
    // catalog — currently Foundations' "Welcome to Public Worship").
    const FUND_1 = "what-is-events-os";
    const FUND_2 = "organizers-and-crew";
    const s = await setupLearner(newT());
    expect(previousModuleInCourse(FUND_2)).toBe(FUND_1);
    await expect(
      s.as.mutation(api.academy.submitQuiz, {
        sectionSlug: FUND_2,
        answers: correctAnswers(FUND_2),
      }),
    ).rejects.toThrow(/first — sections complete in order/);

    await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: FUND_1,
      answers: correctAnswers(FUND_1),
    });
    const res = await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: FUND_2,
      answers: correctAnswers(FUND_2),
    });
    expect(res.passed).toBe(true);

    const progress = await s.as.query(api.academy.myProgress, {});
    const bySlug = new Map(progress.sections.map((x) => [x.slug, x]));
    // anatomy-of-an-event is module 3 of fundamentals, right after the just-
    // passed organizers-and-crew → unlocked.
    expect(bySlug.get(getAcademySection("anatomy-of-an-event")!.slug)!.unlocked).toBe(
      true,
    );
    // being-an-owner is the FIRST module of a DIFFERENT course (owning-an-event)
    // → open from the start under per-course unlock, even though nothing in that
    // course is passed. Under the old global order it locked behind anatomy.
    expect(previousModuleInCourse("being-an-owner")).toBeNull();
    expect(bySlug.get("being-an-owner")!.unlocked).toBe(true);
    // timing-and-offsets is module 4 of fundamentals; its course-predecessor
    // (anatomy) isn't passed yet → still locked.
    expect(bySlug.get("timing-and-offsets")!.unlocked).toBe(false);
  });

  test("a passed section stays unlocked (and retakeable) across a curriculum insert", async () => {
    const s = await setupLearner(newT());
    // Simulate a mid-curriculum INSERT: the learner passed section 3 under an
    // older ordering, but its (new) predecessor has no pass row.
    const section = ACADEMY_SECTIONS[2];
    await run(s.t, (ctx) =>
      ctx.db.insert("academyProgress", {
        chapterId: s.chapterId,
        personId: s.personId,
        sectionSlug: section.slug,
        quizBestScore: section.quiz.length,
        quizTotal: section.quiz.length,
        passedAt: Date.now(),
      }),
    );
    const progress = await s.as.query(api.academy.myProgress, {});
    const row = progress.sections.find((x) => x.slug === section.slug)!;
    expect(row.passed).toBe(true);
    // Passed ⇒ unlocked, even with an unpassed gap before it — an insert
    // must never re-lock sections people already finished.
    expect(row.unlocked).toBe(true);
    // …and a retake isn't gated on the gap either.
    const res = await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: section.slug,
      answers: correctAnswers(section.slug),
    });
    expect(res.passed).toBe(true);
    // The gap itself stays locked: the unpassed section 2 still requires its
    // own predecessor (sequential order holds for new work).
    expect(
      progress.sections.find((x) => x.slug === ACADEMY_SECTIONS[1].slug)!
        .unlocked,
    ).toBe(false);
  });

  test("markRead stamps readAt once and never blocks on order", async () => {
    const s = await setupLearner(newT());
    // Reading is never locked — mark a LATE section read with nothing passed.
    await s.as.mutation(api.academy.markRead, {
      sectionSlug: ACADEMY_SECTIONS[4].slug,
    });
    const first = await s.as.query(api.academy.myProgress, {});
    const readAt = first.sections.find(
      (x) => x.slug === ACADEMY_SECTIONS[4].slug,
    )!.readAt;
    expect(readAt).not.toBeNull();
    await s.as.mutation(api.academy.markRead, {
      sectionSlug: ACADEMY_SECTIONS[4].slug,
    });
    const second = await s.as.query(api.academy.myProgress, {});
    expect(
      second.sections.find((x) => x.slug === ACADEMY_SECTIONS[4].slug)!.readAt,
    ).toBe(readAt); // first open wins
  });

  test("markRead/submitQuiz never create or claim people rows: NO_PERSON", async () => {
    const s = await setupChapter(newT()); // user + membership, NO roster row
    const err = await s.as
      .mutation(api.academy.markRead, { sectionSlug: SECTION_1.slug })
      .then(() => null)
      .catch((e) => e);
    expect(err).not.toBeNull();
    expect(String(err)).toMatch(/NO_PERSON/);

    await expect(
      s.as.mutation(api.academy.submitQuiz, {
        sectionSlug: SECTION_1.slug,
        answers: correctAnswers(SECTION_1.slug),
      }),
    ).rejects.toThrow(/NO_PERSON/);

    // The read-flavored mutations inserted NOTHING — no person, no progress.
    const { people, progress } = await run(s.t, async (ctx) => ({
      people: await ctx.db
        .query("people")
        .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
        .collect(),
      progress: await ctx.db
        .query("academyProgress")
        .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
        .collect(),
    }));
    expect(people).toHaveLength(0);
    expect(progress).toHaveLength(0);
  });
});

describe("per-course unlock (not global sequential)", () => {
  test("with zero progress, exactly the course-first modules are unlocked", async () => {
    const s = await setupLearner(newT());
    const progress = await s.as.query(api.academy.myProgress, {});
    const unlocked = new Set(
      progress.sections.filter((x) => x.unlocked).map((x) => x.slug),
    );
    // Every course's first module opens from the start; nothing else does.
    const firstInCourse = new Set(
      ACADEMY_SECTIONS.filter(
        (x) => previousModuleInCourse(x.slug) === null,
      ).map((x) => x.slug),
    );
    expect(unlocked).toEqual(firstInCourse);
    // One open door per course — five courses, five first modules.
    expect(unlocked.size).toBe(ACADEMY_COURSES.length);
  });

  test("a course's FIRST module is submittable without passing any other course", async () => {
    const s = await setupLearner(newT());
    // Module 1 of event-lead, owning-an-event, and comms-lead respectively —
    // each opens immediately. Global sequential order would have gated every
    // one of these behind the sections that precede it in the curriculum.
    for (const slug of ["tab-tasks", "being-an-owner", "tab-crew-duties"]) {
      expect(previousModuleInCourse(slug)).toBeNull();
      const res = await s.as.mutation(api.academy.submitQuiz, {
        sectionSlug: slug,
        answers: correctAnswers(slug),
      });
      expect(res.passed).toBe(true);
    }
  });

  test("module 2 of a course is locked until module 1 of THAT course passes (comms-lead)", async () => {
    const s = await setupLearner(newT());
    // comms-lead order: tab-crew-duties (1) → tab-comms (2). tab-comms sits
    // EARLIER in the global curriculum, so ONLY per-course unlock gates it —
    // this is the case that would silently pass under the old global rule.
    expect(previousModuleInCourse("tab-comms")).toBe("tab-crew-duties");
    await expect(
      s.as.mutation(api.academy.submitQuiz, {
        sectionSlug: "tab-comms",
        answers: correctAnswers("tab-comms"),
      }),
    ).rejects.toThrow(/first — sections complete in order/);
    // Pass module 1; module 2 opens — no other course touched.
    await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: "tab-crew-duties",
      answers: correctAnswers("tab-crew-duties"),
    });
    const res = await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: "tab-comms",
      answers: correctAnswers("tab-comms"),
    });
    expect(res.passed).toBe(true);
  });

  test("a one-module course (logistics-lead / tab-supplies) is unlocked from the start", async () => {
    const s = await setupLearner(newT());
    expect(previousModuleInCourse("tab-supplies")).toBeNull();
    // Read layer agrees with enforcement: unlocked with zero progress…
    const before = await s.as.query(api.academy.myProgress, {});
    expect(
      before.sections.find((x) => x.slug === "tab-supplies")!.unlocked,
    ).toBe(true);
    // …and submittable immediately, with nothing else passed.
    const res = await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: "tab-supplies",
      answers: correctAnswers("tab-supplies"),
    });
    expect(res.passed).toBe(true);
  });

  test("capstone-join unlocks once being-an-owner passes, independent of other courses", async () => {
    const s = await setupLearner(newT());
    // Pass ONLY being-an-owner (first-in-course → submittable immediately) —
    // no fundamentals, comms, event, or logistics module passed at all.
    await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: "being-an-owner",
      answers: correctAnswers("being-an-owner"),
    });
    const progress = await s.as.query(api.academy.myProgress, {});
    expect(
      progress.sections.find((x) => x.slug === CAPSTONE_JOIN.slug)!.unlocked,
    ).toBe(true);
    // …and startTraining is allowed — the capstone gates ONLY on its course
    // predecessor (being-an-owner), never on the global-previous section.
    const { eventId } = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(eventId).toBeDefined();
  });
});

describe("tenant isolation + chapterProgress gating", () => {
  test("progress lives per chapter — another chapter starts from zero", async () => {
    const t = newT();
    const a = await setupLearner(t, { email: "a@publicworship.life" });
    const b = await setupLearner(t, {
      email: "b@publicworship.life",
      chapterName: "Boston",
    });
    await a.as.mutation(api.academy.submitQuiz, {
      sectionSlug: SECTION_1.slug,
      answers: correctAnswers(SECTION_1.slug),
    });
    const aProgress = await a.as.query(api.academy.myProgress, {});
    expect(aProgress.completed).toBe(1);
    const bProgress = await b.as.query(api.academy.myProgress, {});
    expect(bProgress.completed).toBe(0);
    // …and B's section 2 stays locked by B's OWN chapter-A-independent state.
    await expect(
      b.as.mutation(api.academy.submitQuiz, {
        sectionSlug: SECTION_2.slug,
        answers: correctAnswers(SECTION_2.slug),
      }),
    ).rejects.toThrow(/sections complete in order/);
  });

  test("chapterProgress: admins see counts; plain members get null", async () => {
    const t = newT();
    const s = await setupLearner(t); // membership role "admin"
    await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: SECTION_1.slug,
      answers: correctAnswers(SECTION_1.slug),
    });
    const view = await s.as.query(api.academy.chapterProgress, {});
    expect(view).not.toBeNull();
    expect(view!.total).toBe(ACADEMY_REQUIRED_SECTION_COUNT);
    const me = view!.people.find((p) => p.completed === 1);
    expect(me).toBeDefined();

    // A plain member (no admin role, no reports) is not shown the panel.
    const memberId = await run(t, async (ctx) => {
      const userId = await ctx.db.insert("users", {
        email: "member@publicworship.life",
      });
      await ctx.db.insert("userChapters", {
        userId,
        chapterId: s.chapterId,
        role: "member",
        isActive: true,
        joinedAt: Date.now(),
      });
      return userId;
    });
    const asMember = t.withIdentity({
      subject: `${memberId}|session`,
      issuer: "test",
    });
    expect(await asMember.query(api.academy.chapterProgress, {})).toBeNull();
  });

  test("a stale renamed-slug passed row never inflates chapterProgress", async () => {
    const s = await setupLearner(newT());
    await s.as.mutation(api.academy.submitQuiz, {
      sectionSlug: SECTION_1.slug,
      answers: correctAnswers(SECTION_1.slug),
    });
    // A passed row stranded by a section rename — not in the curriculum.
    await run(s.t, (ctx) =>
      ctx.db.insert("academyProgress", {
        chapterId: s.chapterId,
        personId: s.personId,
        sectionSlug: "retired-section-slug",
        quizBestScore: 3,
        quizTotal: 3,
        passedAt: Date.now(),
      }),
    );
    const view = await s.as.query(api.academy.chapterProgress, {});
    const me = view!.people.find((p) => p.personId === s.personId)!;
    expect(me.completed).toBe(1); // only the real section counts
    expect(me.completed).toBeLessThanOrEqual(me.total);
  });
});

describe("the training-event capstones", () => {
  test("startTraining is gated on being-an-owner, its course-predecessor (CAPSTONE_LOCKED)", async () => {
    // Per-course: capstone-join's predecessor in owning-an-event is
    // being-an-owner (a quiz module), NOT the last global quiz section. A fresh
    // learner hasn't passed it → locked.
    const s = await setupLearner(newT());
    expect(previousModuleInCourse(CAPSTONE_JOIN.slug)).toBe("being-an-owner");
    const err = await s.as
      .mutation(api.academy.startTraining, { capstoneSlug: CAPSTONE_JOIN.slug })
      .then(() => null)
      .catch((e) => e);
    expect(err).not.toBeNull();
    expect(String(err)).toMatch(/CAPSTONE_LOCKED/);
    // No sandbox was minted.
    const events = await run(s.t, (ctx) =>
      ctx.db
        .query("events")
        .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
        .collect(),
    );
    expect(events).toHaveLength(0);
  });

  test("capstone 2 is gated on capstone 1 (live quest completion counts)", async () => {
    const s = await setupTrainee();
    // Quizzes passed, capstone-1 sandbox started but unfinished → locked.
    const err = await s.as
      .mutation(api.academy.startTraining, {
        capstoneSlug: CAPSTONE_PARTY.slug,
      })
      .then(() => null)
      .catch((e) => e);
    expect(err).not.toBeNull();
    expect(String(err)).toMatch(/CAPSTONE_LOCKED/);

    // Finishing capstone 1's quests unlocks capstone 2 WITHOUT a sync — the
    // gate accepts live derivation, not only the stored stamp.
    await completeAllQuests(s, s.eventId);
    const { eventId } = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_PARTY.slug,
    });
    expect(eventId).not.toBe(s.eventId);
  });

  test("startTraining instantiates each capstone's template once per person", async () => {
    const s = await setupTrainee();
    // Calling again resumes the same event instead of creating another.
    const again = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(again.eventId).toBe(s.eventId);

    const event = await run(s.t, (ctx) => ctx.db.get(s.eventId));
    expect(event!.isTraining).toBe(true);
    expect(event!.name).toMatch(/^Training: .+ joins the gathering$/);
    // ~30 days out — the join sandbox models a big event's longer horizon.
    const days = (event!.eventDate - Date.now()) / DAY;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThan(31);
    // Template seeding is idempotent — exactly one platform template per key.
    const joinKey = ACADEMY_TRAINING_TEMPLATES.join_event.templateKey;
    const platforms = await platformTemplates(s);
    expect(platforms.filter((p) => p.platformKey === joinKey)).toHaveLength(1);
  });

  test("a completed training event is reused, not replaced", async () => {
    const s = await setupTrainee();
    await completeAllQuests(s, s.eventId);
    await s.as.mutation(api.academy.syncCapstone, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    await run(s.t, (ctx) => ctx.db.patch(s.eventId, { status: "completed" }));

    const again = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(again.eventId).toBe(s.eventId); // no fresh sandbox
    const trainingEvents = await run(s.t, async (ctx) =>
      (
        await ctx.db
          .query("events")
          .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
          .collect()
      ).filter((e) => e.isTraining === true),
    );
    expect(trainingEvents).toHaveLength(1);
  });

  test("TRAINING_LIMIT caps a person at 5 training events per capstone", async () => {
    const s = await setupLearner(newT());
    await passAllQuizzes(s);
    for (let i = 0; i < 5; i++) {
      const { eventId } = await s.as.mutation(api.academy.startTraining, {
        capstoneSlug: CAPSTONE_JOIN.slug,
      });
      // Cancelled events don't satisfy idempotency, but they count forever.
      await run(s.t, (ctx) => ctx.db.patch(eventId, { status: "cancelled" }));
    }
    const err = await s.as
      .mutation(api.academy.startTraining, { capstoneSlug: CAPSTONE_JOIN.slug })
      .then(() => null)
      .catch((e) => e);
    expect(err).not.toBeNull();
    expect(String(err)).toMatch(/TRAINING_LIMIT/);
  });

  test("startTraining re-seeds quest rows into an active event that lost them", async () => {
    const s = await setupTrainee();
    await run(s.t, async (ctx) => {
      const items = await ctx.db
        .query("eventItems")
        .withIndex("by_event", (q) => q.eq("eventId", s.eventId))
        .collect();
      for (const it of items) await ctx.db.delete(it._id);
    });
    expect(
      (
        await s.as.query(api.academy.trainingStatus, {
          capstoneSlug: CAPSTONE_JOIN.slug,
        })
      )!.total,
    ).toBe(0);

    const again = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(again.eventId).toBe(s.eventId);
    const status = await s.as.query(api.academy.trainingStatus, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(status!.total).toBe(8); // 5 Tasks quests + 3 Comms quests, restored
    expect(status!.doneCount).toBe(0);
    // The heal restores load-bearing SCENERY too, not just quests — the
    // comms quests send the learner to read the Run of Show and Crew Duties.
    const healed = await run(s.t, (ctx) =>
      ctx.db
        .query("eventItems")
        .withIndex("by_event", (q) => q.eq("eventId", s.eventId))
        .collect(),
    );
    expect(healed.some((it) => it.module === "run_of_show")).toBe(true);
    expect(
      healed.filter(
        (it) => it.module === "planning_doc" && !it.title.startsWith("Quest:"),
      ).length,
    ).toBeGreaterThan(0);
    // Re-seeded rows carry real due dates + role links like the originals.
    const items = await run(s.t, (ctx) =>
      ctx.db
        .query("eventItems")
        .withIndex("by_event", (q) => q.eq("eventId", s.eventId))
        .collect(),
    );
    expect(
      items.filter(
        (it) =>
          it.module === "planning_doc" &&
          it.title.startsWith("Quest:") &&
          it.dueDate != null,
      ),
    ).toHaveLength(5);
  });

  test("trainingStatus tracks quests live; both capstones roll into myProgress", async () => {
    const t = newT();
    const s = await setupLearner(t);
    expect(
      await s.as.query(api.academy.trainingStatus, {
        capstoneSlug: CAPSTONE_JOIN.slug,
      }),
    ).toBeNull();
    await passAllQuizzes(s);

    const { eventId } = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    let status = await s.as.query(api.academy.trainingStatus, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(status!.eventId).toBe(eventId);
    expect(status!.total).toBe(8);
    expect(status!.doneCount).toBe(0);
    expect(status!.complete).toBe(false);
    // Quest titles come back with the "Quest:" prefix stripped.
    expect(status!.quests.every((q) => !q.title.startsWith("Quest:"))).toBe(
      true,
    );
    // Checklist keeps workstream story order: Tasks quests before Comms
    // quests (alphabetical would invert them — 'comms' < 'planning_doc').
    expect(status!.quests.map((q) => q.module)).toEqual([
      ...Array(5).fill("planning_doc"),
      ...Array(3).fill("comms"),
    ]);

    // Tick one quest (a comms row → sent, comms' terminal state).
    await run(s.t, async (ctx) => {
      const items = await ctx.db
        .query("eventItems")
        .withIndex("by_event_module", (q) =>
          q.eq("eventId", eventId).eq("module", "comms"),
        )
        .collect();
      const quest = items.find((it) => it.title.startsWith("Quest:"))!;
      await ctx.db.patch(quest._id, { status: "sent" });
    });
    status = await s.as.query(api.academy.trainingStatus, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(status!.doneCount).toBe(1);
    expect(status!.complete).toBe(false);

    // Capstone not passed yet — and myProgress carries the live quest tally
    // on the RIGHT capstone entry.
    let progress = await s.as.query(api.academy.myProgress, {});
    let join = progress.sections.find((x) => x.slug === CAPSTONE_JOIN.slug)!;
    expect(join.passed).toBe(false);
    expect(join.training).toEqual({
      eventId,
      started: true,
      questsDone: 1,
      questsTotal: 8,
      complete: false,
    });
    // Other sections (incl. the not-yet-started party capstone) carry none.
    expect(
      progress.sections
        .filter((x) => x.slug !== CAPSTONE_JOIN.slug)
        .every((x) => x.training === null),
    ).toBe(true);

    // Finish capstone 1, then run capstone 2 end-to-end.
    await completeAllQuests(s, eventId);
    progress = await s.as.query(api.academy.myProgress, {});
    join = progress.sections.find((x) => x.slug === CAPSTONE_JOIN.slug)!;
    expect(join.passed).toBe(true);
    expect(
      progress.sections.find((x) => x.slug === CAPSTONE_PARTY.slug)!.unlocked,
    ).toBe(true);
    // Still open: the party capstone + the three role capstones.
    expect(progress.completed).toBe(ACADEMY_REQUIRED_SECTION_COUNT - 4);

    const party = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_PARTY.slug,
    });
    expect(party.eventId).not.toBe(eventId);
    await completeAllQuests(s, party.eventId);
    progress = await s.as.query(api.academy.myProgress, {});
    expect(
      progress.sections.find((x) => x.slug === CAPSTONE_PARTY.slug)!.passed,
    ).toBe(true);
    expect(progress.completed).toBe(ACADEMY_REQUIRED_SECTION_COUNT - 3);

    // The role capstones close out the trained state.
    for (const c of ROLE_CAPSTONES) await completeCapstone(s, c.slug);
    progress = await s.as.query(api.academy.myProgress, {});
    expect(progress.completed).toBe(ACADEMY_REQUIRED_SECTION_COUNT); // trained

    // …and the manager view derives the same completion.
    const view = await s.as.query(api.academy.chapterProgress, {});
    expect(
      view!.people.some(
        (p) => p.completed === ACADEMY_REQUIRED_SECTION_COUNT,
      ),
    ).toBe(true);
  });

  test("the optional bonus unlocks after capstone 2 but never counts", async () => {
    const s = await setupTrainee();
    await completeAllQuests(s, s.eventId);
    const party = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_PARTY.slug,
    });
    // Bonus locked until the party capstone is done.
    let err = await s.as
      .mutation(api.academy.startTraining, {
        capstoneSlug: CAPSTONE_BONUS.slug,
      })
      .then(() => null)
      .catch((e) => e);
    expect(String(err)).toMatch(/CAPSTONE_LOCKED/);

    await completeAllQuests(s, party.eventId);
    let progress = await s.as.query(api.academy.myProgress, {});
    // Everything but the three (required) role capstones is passed here.
    expect(progress.completed).toBe(ACADEMY_REQUIRED_SECTION_COUNT - 3);
    expect(
      progress.sections.find((x) => x.slug === CAPSTONE_BONUS.slug)!.unlocked,
    ).toBe(true);

    // Run the bonus end-to-end: passed, but completed/total unchanged.
    const bonus = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_BONUS.slug,
    });
    await completeAllQuests(s, bonus.eventId);
    await s.as.mutation(api.academy.syncCapstone, {
      capstoneSlug: CAPSTONE_BONUS.slug,
    });
    progress = await s.as.query(api.academy.myProgress, {});
    expect(
      progress.sections.find((x) => x.slug === CAPSTONE_BONUS.slug)!.passed,
    ).toBe(true);
    expect(progress.completed).toBe(ACADEMY_REQUIRED_SECTION_COUNT - 3);
    expect(progress.total).toBe(ACADEMY_REQUIRED_SECTION_COUNT);
    // chapterProgress ignores it too.
    const view = await s.as.query(api.academy.chapterProgress, {});
    const me = view!.people.find((p) => p.personId === s.personId)!;
    expect(me.completed).toBe(ACADEMY_REQUIRED_SECTION_COUNT - 3);
  });

  test("the party capstone seeds sample teammates + crew, exactly once", async () => {
    const s = await setupTrainee();
    await completeAllQuests(s, s.eventId);
    const party = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_PARTY.slug,
    });

    const { samples, engagements } = await run(s.t, async (ctx) => ({
      samples: (
        await ctx.db
          .query("people")
          .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
          .collect()
      ).filter((p) => p.isSamplePerson === true),
      engagements: await ctx.db
        .query("engagements")
        .withIndex("by_event", (q) => q.eq("eventId", party.eventId))
        .collect(),
    }));
    // Maya + Jordan (teammates, no engagement) exist as SAMPLE people — not
    // placeholders (they must clear a placeholder slot when swapped in) and
    // not team members (real events' pickers never offer them).
    const names = samples.map((p) => p.name);
    expect(names).toContain("Maya (sample teammate)");
    expect(names).toContain("Jordan (sample teammate)");
    expect(
      samples.every(
        (p) => p.isPlaceholder !== true && p.isTeamMember !== true,
      ),
    ).toBe(true);
    // …and Uncle Ray + Cousin Lena were materialized as sandbox crew.
    expect(engagements.length).toBeGreaterThanOrEqual(2);

    // Restarting training never duplicates the teammates.
    await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_PARTY.slug,
    });
    const after = await run(s.t, async (ctx) =>
      (
        await ctx.db
          .query("people")
          .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
          .collect()
      ).filter((p) => p.name === "Maya (sample teammate)"),
    );
    expect(after).toHaveLength(1);

    // Legacy rows from earlier releases (isPlaceholder / isTeamMember Mayas)
    // heal onto the sample-person shape instead of duplicating.
    await run(s.t, (ctx) =>
      ctx.db.patch(after[0]._id, {
        isSamplePerson: undefined,
        isPlaceholder: true,
        isTeamMember: true,
      }),
    );
    await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_PARTY.slug,
    });
    const healed = await run(s.t, (ctx) => ctx.db.get(after[0]._id));
    expect(healed!.isSamplePerson).toBe(true);
    expect(healed!.isPlaceholder).toBeUndefined();
    expect(healed!.isTeamMember).toBeUndefined();
  });

  test("sandbox pickers collapse to the learner + placeholder people", async () => {
    const s = await setupTrainee();
    await completeAllQuests(s, s.eventId);
    const party = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_PARTY.slug,
    });

    // Another REAL team member exists on the roster…
    await run(s.t, (ctx) =>
      ctx.db.insert("people", {
        chapterId: s.chapterId,
        name: "Real Rachel",
        isTeamMember: true,
        createdAt: Date.now(),
      }),
    );

    // Without an eventId: the normal rules — no placeholders and no sample
    // people anywhere.
    const normalTeam = await s.as.query(api.people.teamMembers, {});
    expect(normalTeam.some((p) => p.name === "Real Rachel")).toBe(true);
    expect(normalTeam.some((p) => p.isPlaceholder === true)).toBe(false);
    expect(normalTeam.some((p) => p.isSamplePerson === true)).toBe(false);
    const normalList = await s.as.query(api.people.list, {});
    expect(normalList.some((p) => p.isPlaceholder === true)).toBe(false);
    expect(normalList.some((p) => p.isSamplePerson === true)).toBe(false);

    // Scoped to the training sandbox: the learner + sample people + THIS
    // event's own placeholder crew slots ONLY — Real Rachel can never be
    // roped into a drill, and the JOIN sandbox's Greeter slot (a different
    // event's placeholder) never bleeds into the party sandbox.
    for (const q of [api.people.teamMembers, api.people.list] as const) {
      const scoped = await s.as.query(q, { eventId: party.eventId });
      expect(scoped.some((p) => p.name === "Real Rachel")).toBe(false);
      expect(scoped.some((p) => p._id === s.personId)).toBe(true);
      expect(scoped.some((p) => p.name === "Maya (sample teammate)")).toBe(true);
      expect(scoped.some((p) => p.name === "Greeter (placeholder)")).toBe(
        false,
      );
      expect(
        scoped.every(
          (p) =>
            p._id === s.personId ||
            p.isSamplePerson === true ||
            p.isPlaceholder === true,
        ),
      ).toBe(true);
    }

    // A REAL event's id gives no special scope — normal rules apply.
    const realEventId = await run(s.t, async (ctx) => {
      const anyType = (await ctx.db
        .query("eventTypes")
        .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
        .first())!;
      return await ctx.db.insert("events", {
        chapterId: s.chapterId,
        eventTypeId: anyType._id,
        templateVersion: 1,
        name: "Real event",
        eventDate: Date.now() + 7 * DAY,
        ownerPersonId: s.personId,
        status: "planning",
        createdBy: s.userId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    const unscoped = await s.as.query(api.people.teamMembers, {
      eventId: realEventId,
    });
    expect(unscoped.some((p) => p.name === "Real Rachel")).toBe(true);
    expect(unscoped.some((p) => p.isPlaceholder === true)).toBe(false);
  });
});

describe("the role capstones (comms / event / logistics lead)", () => {
  test("each is the last module of its role course, gated on that course's quizzes", async () => {
    expect(previousModuleInCourse(CAPSTONE_COMMS.slug)).toBe("tab-comms");
    expect(previousModuleInCourse(CAPSTONE_EVENT_LEAD.slug)).toBe(
      "tab-permits",
    );
    expect(previousModuleInCourse(CAPSTONE_LOGISTICS.slug)).toBe(
      "keeping-inventory",
    );
    // A fresh learner (no quizzes) can't start one.
    const s = await setupLearner(newT());
    const err = await s.as
      .mutation(api.academy.startTraining, {
        capstoneSlug: CAPSTONE_COMMS.slug,
      })
      .then(() => null)
      .catch((e) => e);
    expect(String(err)).toMatch(/CAPSTONE_LOCKED/);
  });

  test("each runs end-to-end: sandbox, quests, live pass, course badge", async () => {
    const s = await setupLearner(newT());
    await passAllQuizzes(s);
    // Quiz passes alone no longer earn the role courses — the capstone gates.
    const badgesBefore = await run(s.t, async (ctx) =>
      (
        await ctx.db
          .query("courseCompletions")
          .withIndex("by_chapter_and_person", (q) =>
            q.eq("chapterId", s.chapterId).eq("personId", s.personId),
          )
          .collect()
      ).map((r) => r.courseSlug),
    );
    expect(badgesBefore).not.toContain("comms-lead");
    expect(badgesBefore).not.toContain("event-lead");
    expect(badgesBefore).not.toContain("logistics-lead");

    const expected: Array<
      [section: (typeof ROLE_CAPSTONES)[number], quests: number, course: string]
    > = [
      [CAPSTONE_COMMS, 9, "comms-lead"],
      [CAPSTONE_EVENT_LEAD, 9, "event-lead"],
      [CAPSTONE_LOGISTICS, 8, "logistics-lead"],
    ];
    for (const [section, questCount, courseSlug] of expected) {
      const { eventId } = await s.as.mutation(api.academy.startTraining, {
        capstoneSlug: section.slug,
      });
      const status = await s.as.query(api.academy.trainingStatus, {
        capstoneSlug: section.slug,
      });
      expect(status!.eventId).toBe(eventId);
      expect(status!.total).toBe(questCount);
      expect(status!.doneCount).toBe(0);

      await completeAllQuests(s, eventId);
      const progress = await s.as.query(api.academy.myProgress, {});
      expect(
        progress.sections.find((x) => x.slug === section.slug)!.passed,
      ).toBe(true);
      // syncCapstone stamps the pass and awards the role course's badge.
      await s.as.mutation(api.academy.syncCapstone, {
        capstoneSlug: section.slug,
      });
      const rows = await run(s.t, (ctx) =>
        ctx.db
          .query("courseCompletions")
          .withIndex("by_chapter_and_person", (q) =>
            q.eq("chapterId", s.chapterId).eq("personId", s.personId),
          )
          .collect(),
      );
      expect(rows.map((r) => r.courseSlug)).toContain(courseSlug);
    }
  });

  test("the comms capstone seeds a four-person bench and open crew slots", async () => {
    const s = await setupLearner(newT());
    await passAllQuizzes(s);
    const { eventId } = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_COMMS.slug,
    });

    const { samples, engagements, expectations } = await run(
      s.t,
      async (ctx) => ({
        samples: (
          await ctx.db
            .query("people")
            .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
            .collect()
        ).filter((p) => p.isSamplePerson === true),
        engagements: await ctx.db
          .query("engagements")
          .withIndex("by_event", (q) => q.eq("eventId", eventId))
          .collect(),
        expectations: (
          await ctx.db
            .query("eventItems")
            .withIndex("by_event_module", (q) =>
              q.eq("eventId", eventId).eq("module", "volunteer_expectations"),
            )
            .collect()
        ),
      }),
    );
    // The simulated people list the learner recruits from.
    const names = samples.map((p) => p.name);
    for (const n of ["Maya", "Jordan", "Sam", "Priya"]) {
      expect(names).toContain(`${n} (sample teammate)`);
    }
    // Three role-shaped placeholder slots to fill.
    expect(engagements.length).toBeGreaterThanOrEqual(3);
    // Crew expectations start EMPTY — writing the duties IS the capstone.
    expect(expectations).toHaveLength(0);
  });
});

describe("training template spec-version refresh", () => {
  test("a stale platform template is rebuilt in place on next start", async () => {
    const s = await setupTrainee();
    // Simulate a chapter seeded by an older release: wind the join template
    // back to version 1 and strip its quest rows.
    const platform = (await platformTemplates(s)).find(
      (t) =>
        t.platformKey === ACADEMY_TRAINING_TEMPLATES.join_event.templateKey,
    )!;
    await run(s.t, async (ctx) => {
      await ctx.db.patch(platform._id, { version: 1 });
      const items = await ctx.db
        .query("templateItems")
        .withIndex("by_eventType", (q) => q.eq("eventTypeId", platform._id))
        .collect();
      for (const it of items) await ctx.db.delete(it._id);
    });

    // A fresh learner starting the capstone gets the CURRENT spec content.
    const other = await setupLearner(s.t, {
      email: "second@publicworship.life",
      name: "Second Learner",
    });
    // Same chapter: rebind the second learner's membership + person row.
    await run(s.t, async (ctx) => {
      const memberships = await ctx.db.query("userChapters").collect();
      for (const m of memberships) {
        if (m.userId === other.userId) {
          await ctx.db.patch(m._id, { chapterId: s.chapterId });
        }
      }
      await ctx.db.patch(other.personId, { chapterId: s.chapterId });
    });
    await passAllQuizzes(other);
    const { eventId } = await other.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    const status = await other.as.query(api.academy.trainingStatus, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(status!.eventId).toBe(eventId);
    expect(status!.total).toBe(8); // rebuilt from the current spec
    const refreshed = await run(s.t, (ctx) => ctx.db.get(platform._id));
    expect(refreshed!.version).toBeGreaterThan(1);
  });
});

describe("syncCapstone persists a capstone", () => {
  test("no stamp before the quests are done", async () => {
    const s = await setupTrainee();
    const res = await s.as.mutation(api.academy.syncCapstone, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(res.passed).toBe(false);
    expect(await capstoneRow(s, CAPSTONE_JOIN.slug)).toBeNull();
  });

  test("stamps once done; the pass survives completing the sandbox", async () => {
    const s = await setupTrainee();
    await completeAllQuests(s, s.eventId);
    const res = await s.as.mutation(api.academy.syncCapstone, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect(res.passed).toBe(true);
    const row = await capstoneRow(s, CAPSTONE_JOIN.slug);
    expect(row?.passedAt).toBeTypeOf("number");

    // Idempotent — a second sync never re-stamps.
    await s.as.mutation(api.academy.syncCapstone, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    expect((await capstoneRow(s, CAPSTONE_JOIN.slug))!.passedAt).toBe(
      row!.passedAt,
    );

    // The learner completes their sandbox (exactly what the curriculum
    // teaches) — the capstone must stay passed.
    await run(s.t, (ctx) => ctx.db.patch(s.eventId, { status: "completed" }));
    const progress = await s.as.query(api.academy.myProgress, {});
    const join = progress.sections.find(
      (x) => x.slug === CAPSTONE_JOIN.slug,
    )!;
    expect(join.passed).toBe(true);
    expect(join.passedAt).toBe(row!.passedAt);

    // chapterProgress reads the stored stamp too (every quiz + 1 of the 5
    // required capstones — party + the three role capstones still open).
    const view = await s.as.query(api.academy.chapterProgress, {});
    expect(
      view!.people.find((p) => p.personId === s.personId)!.completed,
    ).toBe(ACADEMY_REQUIRED_SECTION_COUNT - 4);
  });
});

describe("the platform training templates are protected + hidden", () => {
  test("eventTypes.list hides them; update/archive/createFromTemplate reject them", async () => {
    const s = await setupTrainee();
    const platforms = await platformTemplates(s);
    expect(platforms.length).toBeGreaterThanOrEqual(1);
    const platform = platforms[0];

    // Gone from the Templates tab / New Event picker…
    const listed = await s.as.query(api.eventTypes.list, {});
    expect(listed.some((t) => t._id === platform._id)).toBe(false);

    // …and immune to user edits, archiving, and direct event creation.
    await expect(
      s.as.mutation(api.eventTypes.update, {
        eventTypeId: platform._id,
        name: "My template now",
      }),
    ).rejects.toThrow(/managed by the platform/);
    await expect(
      s.as.mutation(api.eventTypes.archive, { eventTypeId: platform._id }),
    ).rejects.toThrow(/managed by the platform/);
    await expect(
      s.as.mutation(api.events.createFromTemplate, {
        eventTypeId: platform._id,
        name: "Sneaky real event",
        eventDate: Date.now() + 7 * DAY,
      }),
    ).rejects.toThrow(/Training runs start from the Academy/);
  });

  test("a user template squatting the slug doesn't hijack the Academy", async () => {
    const s = await setupLearner(newT());
    await passAllQuizzes(s);
    const joinKey = ACADEMY_TRAINING_TEMPLATES.join_event.templateKey;
    // A user-made template grabs the exact platform slug…
    const squatterId = await run(s.t, (ctx) =>
      ctx.db.insert("eventTypes", {
        chapterId: s.chapterId,
        name: "Academy Join Event",
        slug: joinKey,
        disabledCoreModules: [],
        version: 1,
        isArchived: false,
        createdBy: s.userId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );

    // …but startTraining seeds + uses the REAL platform template anyway.
    const { eventId } = await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    const { event, platform } = await run(s.t, async (ctx) => ({
      event: await ctx.db.get(eventId),
      platform: (
        await ctx.db
          .query("eventTypes")
          .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
          .collect()
      ).find((et) => et.isPlatform === true && et.platformKey === joinKey),
    }));
    expect(platform).toBeDefined();
    expect(platform!._id).not.toBe(squatterId);
    expect(platform!.slug).toBe(`${joinKey}-2`);
    expect(event!.eventTypeId).toBe(platform!._id);
    // The sandbox has its quests (proof it wasn't spun from the empty squatter).
    expect(
      (
        await s.as.query(api.academy.trainingStatus, {
          capstoneSlug: CAPSTONE_JOIN.slug,
        })
      )!.total,
    ).toBe(8);
    // The squatter stays a normal user template: listed, editable.
    const listed = await s.as.query(api.eventTypes.list, {});
    expect(listed.some((t) => t._id === squatterId)).toBe(true);
    expect(listed.some((t) => t._id === platform!._id)).toBe(false);
    // Repeat starts keep matching on platformKey — no duplicate seeding.
    await s.as.mutation(api.academy.startTraining, {
      capstoneSlug: CAPSTONE_JOIN.slug,
    });
    const platforms = await platformTemplates(s);
    expect(platforms.filter((p) => p.platformKey === joinKey)).toHaveLength(1);
  });
});

describe("training events never pollute operations", () => {
  async function withTraining(): Promise<LearnerSetup & { eventId: Id<"events"> }> {
    return await setupTrainee();
  }

  test("events.list hides training events in both scopes unless opted in", async () => {
    const s = await withTraining();
    expect(await s.as.query(api.events.list, {})).toHaveLength(0);
    expect(await s.as.query(api.events.list, { scope: "all" })).toHaveLength(0);
    const withFlag = await s.as.query(api.events.list, {
      scope: "all",
      includeTraining: true,
    });
    expect(withFlag).toHaveLength(1);
    expect(withFlag[0]._id).toBe(s.eventId);
  });

  test("events.current and dashboard.summary exclude training events", async () => {
    const s = await withTraining();
    expect(await s.as.query(api.events.current, {})).toHaveLength(0);
    const summary = await s.as.query(api.dashboard.summary, {});
    expect(summary.upcomingCount).toBe(0);
    expect(summary.nextEvent).toBeNull();
  });

  test("org.workload excludes training events and their role rows", async () => {
    const s = await withTraining();
    // Hold a role on the training event — a learner assigning themselves
    // Comms Lead is quest #1, so this row WILL exist in real data.
    await run(s.t, async (ctx) => {
      const role = await ctx.db
        .query("eventRoles")
        .withIndex("by_event", (q) => q.eq("eventId", s.eventId))
        .first();
      await ctx.db.insert("roleAssignments", {
        eventId: s.eventId,
        chapterId: s.chapterId,
        roleId: role!._id,
        personId: s.personId,
        createdAt: Date.now(),
      });
    });
    const workload = await s.as.query(api.org.workload, {
      personId: s.personId,
    });
    const mine = workload!.members.find((m) => m._id === s.personId)!;
    expect(mine.events).toHaveLength(0); // owned training event hidden
    expect(mine.roles).toHaveLength(0); // its role assignment hidden
  });

  test("reminder collection skips training quest rows entirely", async () => {
    const s = await withTraining();
    // Quest rows are due-dated (T-14…T-1 of an event 14 days out) and resolve
    // to the emailable event owner — without the exclusion they would email.
    const recipients = await s.t.query(internal.reminders.openWorkForChapter, {
      chapterId: s.chapterId,
      now: Date.now(),
    });
    expect(recipients).toHaveLength(0);
  });

  test("projects wrapping a training event are skipped by reminders", async () => {
    const s = await withTraining();
    const now = Date.now();
    await run(s.t, async (ctx) => {
      // A project pointing at the training sandbox — must never email.
      await ctx.db.insert("projects", {
        chapterId: s.chapterId,
        name: "Training wrapper",
        status: "in_progress",
        ownerPersonId: s.personId,
        eventId: s.eventId,
        deadline: now + DAY,
        createdBy: s.userId,
        createdAt: now,
        updatedAt: now,
      });
      // A control project with no event link — collected as usual.
      await ctx.db.insert("projects", {
        chapterId: s.chapterId,
        name: "Real project",
        status: "in_progress",
        ownerPersonId: s.personId,
        deadline: now + DAY,
        createdBy: s.userId,
        createdAt: now,
        updatedAt: now,
      });
    });
    const recipients = await s.t.query(internal.reminders.openWorkForChapter, {
      chapterId: s.chapterId,
      now,
    });
    expect(recipients).toHaveLength(1);
    expect(recipients[0].entries.map((e) => e.name)).toEqual(["Real project"]);
  });

  test("a REAL event still flows to lists and reminders (control)", async () => {
    const s = await withTraining();
    // A non-training event from the same training template shape: instantiate
    // from the platform template WITHOUT the flag — the exclusions must key
    // on isTraining, not on the template.
    await run(s.t, async (ctx) => {
      const et = (
        await ctx.db
          .query("eventTypes")
          .withIndex("by_chapter", (q) => q.eq("chapterId", s.chapterId))
          .collect()
      ).find((x) => x.isPlatform === true)!;
      const { instantiateEvent } = await import("../lib/templates");
      await instantiateEvent(ctx, {
        eventType: et,
        chapterId: s.chapterId,
        userId: s.userId,
        name: "Real event",
        eventDate: Date.now() + 5 * DAY,
      });
    });
    const list = await s.as.query(api.events.list, {});
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("Real event");
    const recipients = await s.t.query(internal.reminders.openWorkForChapter, {
      chapterId: s.chapterId,
      now: Date.now(),
    });
    expect(recipients.length).toBeGreaterThan(0);
  });
});
