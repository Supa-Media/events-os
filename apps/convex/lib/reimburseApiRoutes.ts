/**
 * The public reimbursement page's same-origin JSON API + its one public read
 * query. Every /api/reimburse/* route the client script (in reimbursePage.ts)
 * calls, registered onto the main router by http.ts via
 * `registerReimburseApiRoutes`. Mirrors ticketApiRoutes.ts.
 *
 * NO sign-in on any of these. A NEW request needs an open one-time invite a
 * team member made (`reimbursementInvites.ts`); a request's secret token
 * scopes everything after that. Each route calls an internal function in
 * reimbursements.ts and returns JSON; thrown ConvexErrors map to a 400.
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
  type ExternalAccountFunding,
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

/** The caller's IP from standard proxy headers (Convex's `httpAction` `req`
 *  has no `.ip` of its own). `x-forwarded-for` is a comma-separated hop chain
 *  that proxies APPEND to as a request passes through them, so the LAST entry
 *  is the address the platform's own edge proxy observed for its peer — the
 *  one entry the client cannot spoof. The FIRST entry (and everything before
 *  the last hop) is client-claimable: a client can send its own
 *  `x-forwarded-for` header with an arbitrary value prepended. Falls back to
 *  `x-real-ip`. Neither is guaranteed present (e.g. a direct, non-proxied
 *  request in a test), so the caller must treat this as best-effort. */
function clientIpFromRequest(req: Request): string | undefined {
  const forwarded = req.headers.get("x-forwarded-for");
  const last = forwarded
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .pop();
  if (last) return last;
  const real = req.headers.get("x-real-ip")?.trim();
  return real || undefined;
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

/** Coerce an untrusted line-items payload into the submit mutation's shape.
 *  Money + `transactionDate` are sanity-checked server-side; the receipt id is
 *  verified to belong to the chapter's storage; the substantiation block goes
 *  through `toCoding` above and is validated by the shared
 *  `codingFieldProblems` server-side.
 *
 *  `categoryId` rides along now (founder decision, 2026-08-1x — see
 *  `chapterForReimburse`'s doc) as a bare string, unvalidated HERE: the real
 *  gate is `sanitizePublicCategoryId` in `submitPublicReimbursement`, which
 *  drops anything that isn't a real, active, same-chapter category —
 *  SILENTLY, so this coercion step never has to distinguish "malformed" from
 *  "not ours" (an unauthenticated caller gets no signal either way). `fundId`
 *  stays UNCOLLECTED — there's still no fund picker on this page. */
function toLines(raw: unknown): Array<
  {
    description: string;
    amountCents: number;
    receiptStorageId?: Id<"_storage">;
    transactionDate?: number;
    categoryId?: Id<"budgetCategories">;
  } & LineCodingPayload
> {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const it = item as Record<string, unknown>;
    return {
      description: String(it.description ?? ""),
      amountCents: Math.round(Number(it.amountCents)),
      receiptStorageId: it.receiptStorageId
        ? (it.receiptStorageId as Id<"_storage">)
        : undefined,
      transactionDate:
        it.transactionDate != null && it.transactionDate !== ""
          ? Math.round(Number(it.transactionDate))
          : undefined,
      categoryId: it.categoryId
        ? (String(it.categoryId) as Id<"budgetCategories">)
        : undefined,
      ...toCoding(it),
    };
  });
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

/** The body's one-time link, if it is open for this chapter; throws otherwise.
 *  See `reimbursementInvites.ts`. */
async function requireInviteOpen(
  ctx: ActionCtx,
  body: JsonBody,
  chapterSlug: string,
): Promise<string> {
  const token = String(body.invite ?? "");
  const open = token
    ? await ctx.runQuery(internal.reimbursementInvites.openInvite, {
        token,
        chapterSlug,
      })
    : null;
  if (!open) {
    throw new ConvexError({
      code: "INVITE_CLOSED",
      message:
        "You need a reimbursement link from someone on the team, and each link works once. Ask them for a new one.",
    });
  }
  return token;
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

  // Submit the request → { token, reference }. ORCHESTRATES the two steps a
  // NEW reimbursement now requires: `linkPublicBankAccount` (an action, no
  // token — the request doesn't exist yet) creates the real Increase
  // External Account from the posted routing/account/type FIRST, THEN
  // `submitPublicReimbursement` (a mutation) writes the request with the
  // resulting `externalAccountId`. No request can be created without a full
  // ACH destination (owner mandate) — a failed/unconfigured bank link
  // surfaces as a 400 before anything is written.
  http.route({
    path: "/api/reimburse/submit",
    method: "POST",
    handler: jsonPost(async (ctx, body, req) => {
      const clientIp = clientIpFromRequest(req);
      const chapterSlug = String(body.chapterSlug ?? "");
      // A one-time link a team member made is the ONLY way in without an
      // account. Check it is open BEFORE the bank link, so a guessed or spent
      // token never mints an external account at the payout provider. The
      // mutation checks again and consumes it atomically.
      const inviteToken = await requireInviteOpen(ctx, body, chapterSlug);
      const bank = await ctx.runAction(internal.reimbursements.linkPublicBankAccount, {
        routingNumber: String(body.routingNumber ?? ""),
        accountNumber: String(body.accountNumber ?? ""),
        accountHolderName: optStr(body.accountHolderName),
        funding: optStr(body.funding) as ExternalAccountFunding | undefined,
        clientIp,
      });
      if (!bank.linked || !bank.externalAccountId) {
        throw new ConvexError({
          code: "BANK_LINK_FAILED",
          message:
            "We couldn't verify those bank details. Please double check them and try again.",
        });
      }
      return await ctx.runMutation(internal.reimbursements.submitPublicReimbursement, {
        chapterSlug,
        inviteToken,
        payeeName: String(body.payeeName ?? ""),
        // Required now (SoD + reminder contact) — the mutation rejects a blank.
        payeeEmail: String(body.payeeEmail ?? ""),
        payeePhone: optStr(body.payeePhone),
        // Required (the "why") — the mutation rejects a blank.
        purpose: String(body.purpose ?? ""),
        requestPreApproval: body.requestPreApproval === true,
        // When the claimant plans to buy (ms) — pre-approval asks only; the
        // mutation rejects one on a plain submission (and sanity-checks the
        // window server-side).
        plannedPurchaseDate:
          body.plannedPurchaseDate != null && body.plannedPurchaseDate !== ""
            ? Math.round(Number(body.plannedPurchaseDate))
            : undefined,
        lines: toLines(body.lines),
        // Never the raw routing/account numbers — only the Increase
        // reference id + a display last-4 land in Convex.
        externalAccountId: bank.externalAccountId,
        bankAccountLast4: bank.last4,
        // Forwarded so the mutation can rate-limit per IP (see reimbursements.ts).
        clientIp,
      });
    }),
  });

  // Pre-submit receipt-upload URL — no request token yet (the request doesn't
  // exist), so it is scoped by the one-time invite + rate-limited per IP. The client uploads each
  // line's receipt HERE before calling /api/reimburse/submit, then includes
  // the returned storageId as that line's `receiptStorageId`.
  http.route({
    path: "/api/reimburse/pre-upload-url",
    method: "POST",
    handler: jsonPost(async (ctx, body, req) => {
      const chapterSlug = String(body.chapterSlug ?? "");
      const inviteToken = await requireInviteOpen(ctx, body, chapterSlug);
      const uploadUrl = await ctx.runMutation(
        internal.reimbursements.preSubmitUploadUrl,
        { chapterSlug, clientIp: clientIpFromRequest(req), inviteToken },
      );
      return { uploadUrl };
    }),
  });

  // Accountless receipt-upload URL (token-scoped) → { uploadUrl }. Kept for
  // REPLACING a receipt on an already-editable, already-submitted request
  // (the initial submission's receipts now go through pre-upload-url above).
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
