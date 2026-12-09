/**
 * The public reimbursement page's same-origin JSON API + its one public read
 * query. Every /api/reimburse/* route the client script (in reimbursePage.ts)
 * calls, registered onto the main router by http.ts via
 * `registerReimburseApiRoutes`. Mirrors ticketApiRoutes.ts.
 *
 * NO auth on any of these — the chapter slug scopes the form and a request's
 * secret token scopes everything else (the same access model as the accountless
 * RSVP/ticket flow). Each route calls a public function in reimbursements.ts and
 * returns JSON; thrown ConvexErrors map to a 400.
 */
import type { HttpRouter } from "convex/server";
import { httpAction, query } from "../_generated/server";
import type { ActionCtx } from "../_generated/server";
import { api, internal } from "../_generated/api";
import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import {
  ATTENDEE_AFFILIATIONS,
  EXPENSE_TYPES,
  MIN_PURPOSE_LENGTH,
  type AttendeeAffiliation,
  type ExpenseType,
} from "@events-os/shared";
import { codingPolicy } from "./transactionCoding";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Map a thrown ConvexError to its friendly message (generic fallback). */
function errorJson(err: unknown): Response {
  const message =
    (err as { data?: { message?: string } })?.data?.message ??
    "Something went wrong. Please try again.";
  return json({ error: message }, 400);
}

type JsonBody = Record<string, unknown>;

/** Wrap a public JSON POST endpoint: parse body, run handler, return its result
 *  as JSON (or `{ ok: true }`), map a thrown ConvexError to a 400. `run` also
 *  receives the raw `Request` (most routes ignore it) — the `submit` route
 *  uses it to forward the caller's IP for rate-limiting, which a Convex
 *  mutation can't read for itself. */
function jsonPost(
  run: (ctx: ActionCtx, body: JsonBody, req: Request) => Promise<unknown>,
) {
  return httpAction(async (ctx, req) => {
    try {
      const body = (await req.json()) as JsonBody;
      return json((await run(ctx, body, req)) ?? { ok: true });
    } catch (err) {
      return errorJson(err);
    }
  });
}

/** Optional string field from an untrusted JSON body. */
function optStr(value: unknown): string | undefined {
  return value ? String(value) : undefined;
}

/** One line's §274(d) substantiation, coerced from untrusted JSON. Only the
 *  SHAPE is settled here — every "is this complete?" question belongs to the
 *  shared `codingFieldProblems` behind `reimbursements.ts`, so this page can
 *  never enforce a different standard than the in-app form.
 *
 *  Enum values are checked against the shared tuples rather than cast: an
 *  unrecognized one would otherwise fail deep in Convex arg validation as an
 *  opaque 400, and "pick one of these" is a fixable answer.
 *
 *  Attendee `personId` is deliberately NOT accepted: the public page never
 *  sees the chapter's roster (unlike categories, reversed 2026-08-1x — see
 *  `chapterForReimburse`'s doc — the roster stays off this page: naming a
 *  real person by id is a different kind of disclosure than a category
 *  name, which is already public via the ledger), so a public attendee is
 *  always free text. */
type LineCodingPayload = {
  expenseType?: ExpenseType;
  businessPurpose?: string;
  travelFrom?: string;
  travelTo?: string;
  headcount?: number;
  attendees?: Array<{ name: string; affiliation: AttendeeAffiliation }>;
  groupDescription?: string;
};

function toCoding(it: Record<string, unknown>): LineCodingPayload {
  const expenseType = it.expenseType ? String(it.expenseType) : undefined;
  if (expenseType && !EXPENSE_TYPES.includes(expenseType as ExpenseType)) {
    throw new ConvexError({
      code: "INVALID_INPUT",
      message: "Pick an expense type from the list.",
    });
  }
  const rawAttendees = Array.isArray(it.attendees) ? it.attendees : [];
  const attendees = rawAttendees.map((a) => {
    const at = a as { name?: unknown; affiliation?: unknown };
    const affiliation = String(at.affiliation ?? "");
    if (!ATTENDEE_AFFILIATIONS.includes(affiliation as AttendeeAffiliation)) {
      throw new ConvexError({
        code: "INVALID_INPUT",
        message: "Pick how each attendee relates to the organization.",
      });
    }
    return {
      name: String(at.name ?? ""),
      affiliation: affiliation as AttendeeAffiliation,
    };
  });
  return {
    expenseType: expenseType as ExpenseType | undefined,
    businessPurpose: optStr(it.businessPurpose),
    travelFrom: optStr(it.travelFrom),
    travelTo: optStr(it.travelTo),
    headcount:
      it.headcount != null && it.headcount !== ""
        ? Math.round(Number(it.headcount))
        : undefined,
    attendees: attendees.length > 0 ? attendees : undefined,
    groupDescription: optStr(it.groupDescription),
  };
}

/** Coerce an untrusted REVISION payload — the same substantiation block, but
 *  addressed to lines that already exist (`lineId`). */
function toRevisedLines(raw: unknown): Array<
  { lineId: Id<"reimbursementLineItems"> } & LineCodingPayload
> {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const it = item as Record<string, unknown>;
    return {
      lineId: String(it.lineId ?? "") as Id<"reimbursementLineItems">,
      ...toCoding(it),
    };
  });
}

export function registerReimburseApiRoutes(http: HttpRouter): void {
  // Chapter display data for the form (categories + fund each maps to).
  http.route({
    path: "/api/reimburse/chapter",
    method: "GET",
    handler: httpAction(async (ctx, req) => {
      const url = new URL(req.url);
      const slug = url.searchParams.get("slug") ?? "";
      const chapter = await ctx.runQuery(
        api.lib.reimburseApiRoutes.chapterForReimburse,
        { slug },
      );
      if (!chapter) return json({ error: "Not found" }, 404);
      return json(chapter);
    }),
  });

  // There is no anonymous submit or pre-submit upload route. They were removed
  // on 2026-12-09 after anonymous probes filed fake reimbursements through
  // them; a new reimbursement is filed in the app by a signed-in member
  // (`submitReimbursement`). The token-scoped routes below remain so people
  // who filed earlier can still follow up on their own request.
  // Accountless receipt-upload URL (token-scoped) → { uploadUrl }. For
  // REPLACING a receipt on an already-editable, already-submitted request.
  http.route({
    path: "/api/reimburse/upload-url",
    method: "POST",
    handler: jsonPost(async (ctx, body) => {
      const uploadUrl = await ctx.runMutation(
        internal.reimbursements.publicUploadUrl,
        { token: String(body.token ?? "") },
      );
      return { uploadUrl };
    }),
  });

  // Attach an uploaded receipt to one of the claimant's lines (token-scoped).
  http.route({
    path: "/api/reimburse/attach-receipt",
    method: "POST",
    handler: jsonPost((ctx, body) =>
      ctx.runMutation(internal.reimbursements.attachPublicReceipt, {
        token: String(body.token ?? ""),
        lineId: String(body.lineId ?? "") as Id<"reimbursementLineItems">,
        receiptStorageId: String(
          body.receiptStorageId ?? "",
        ) as Id<"_storage">,
      }),
    ),
  });

  // Resubmit a sent-back request with revised per-line substantiation
  // (token-scoped). A POST, never a GET: mail scanners prefetch links, and a
  // state change on a GET would let a scanner resubmit somebody's request for
  // them (see `lib/projectActionPage.ts`'s module doc for the same trap).
  http.route({
    path: "/api/reimburse/resubmit",
    method: "POST",
    handler: jsonPost((ctx, body) =>
      ctx.runMutation(internal.reimbursements.resubmitPublicReimbursement, {
        token: String(body.token ?? ""),
        lines: toRevisedLines(body.lines),
      }),
    ),
  });

  // Claimant status view (token-scoped) → getPublicReimbursement (or 404).
  http.route({
    path: "/api/reimburse/status",
    method: "GET",
    handler: httpAction(async (ctx, req) => {
      const url = new URL(req.url);
      const token = url.searchParams.get("token") ?? "";
      const view = await ctx.runQuery(
        api.reimbursements.getPublicReimbursement,
        { token },
      );
      if (!view) return json({ error: "Not found" }, 404);
      return json(view);
    }),
  });

  // Line ids (token-scoped, order-sorted) so the client can attach receipts to
  // the right line — the documented status view omits ids by design.
  http.route({
    path: "/api/reimburse/lines",
    method: "GET",
    handler: httpAction(async (ctx, req) => {
      const url = new URL(req.url);
      const token = url.searchParams.get("token") ?? "";
      const lines = await ctx.runQuery(api.lib.reimburseApiRoutes.linesForToken, {
        token,
      });
      if (!lines) return json({ error: "Not found" }, 404);
      return json(lines);
    }),
  });
}

// ── Public read queries backing the page (registered as api functions) ────────

// A generous bound on a public-facing category list (mirrors
// `insertDefaultExpenseCategories`'s own scan limit, but small — the org's
// categories number in the dozens, and this rides on every form load).
const PUBLIC_CATEGORY_LIMIT = 500;

/**
 * Chapter display data for the public reimburse form, by slug. Public (no auth)
 * — the chapter's name + its own slug, PLUS the ORG's active budget categories
 * (id, name, `expenseType` hint). The list stopped being the chapter's own on
 * 2026-08-14; every chapter's form now offers the same labels, which is what
 * the claimant-facing copy already implied.
 *
 * Category names ride here (founder decision, verbatim: "i don't see an
 * issue with allowing them to see the buckets and then we can correct it on
 * our end") — REVERSING the earlier privacy posture, on the reasoning that
 * category names are already public via the published ledger (every
 * transaction prints its category), so handing them to the form ahead of
 * time discloses nothing new. What a claimant picks here is a SUGGESTION,
 * not a decision: `submitPublicReimbursement` re-validates the id is a real,
 * active category before persisting it, and a finance manager can always
 * correct it at review (see that mutation's own doc, and
 * `reimbursements.ts#get`'s line projection).
 *
 * It DOES carry the org's coding policy numbers (the meal-names threshold and
 * the business-purpose floor) — not chapter data, just the rule the server
 * will enforce, so the form asks for names at exactly the headcount the
 * server requires them at instead of hard-coding a copy of the threshold.
 *
 * Null when the slug is unknown.
 */
export const chapterForReimburse = query({
  args: { slug: v.string() },
  handler: async (ctx, { slug }) => {
    const chapter = await ctx.db
      .query("chapters")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .unique();
    if (!chapter) return null;
    const { namesMaxHeadcount } = await codingPolicy(ctx);
    const categoryRows = await ctx.db
      .query("budgetCategories")
      .take(PUBLIC_CATEGORY_LIMIT);
    const categories = categoryRows
      .filter((c) => c.isActive !== false)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .map((c) => ({
        id: String(c._id),
        name: c.name,
        ...(c.expenseType ? { expenseTypeHint: c.expenseType } : {}),
      }));

    return {
      slug: chapter.slug ?? slug,
      name: chapter.name,
      namesMaxHeadcount,
      minPurposeLength: MIN_PURPOSE_LENGTH,
      categories,
    };
  },
});

/**
 * A request's line ids (order-sorted) for its token holder — lets the
 * accountless client attach receipts to a specific line. Token-scoped: returns
 * null for an unknown token, and never leaks anything but ids the token already
 * owns. Kept here (not reimbursements.ts) since it exists only for this page.
 */
export const linesForToken = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const req = await ctx.db
      .query("reimbursementRequests")
      .withIndex("by_token", (q) => q.eq("token", token))
      .unique();
    if (!req) return null;
    const lines = await ctx.db
      .query("reimbursementLineItems")
      .withIndex("by_reimbursement", (q) => q.eq("reimbursementId", req._id))
      .take(200);
    lines.sort((a, b) => a.order - b.order);
    return lines.map((l) => ({
      lineId: String(l._id),
      order: l.order,
      description: l.description,
      hasReceipt: !!l.receiptStorageId,
    }));
  },
});
