import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The backer thank-you gift: a POOL of one-time Shopify discount codes, one
 * handed to each backer (owner, 2026-11-29: "a static list of like 100 of
 * these codes, and for every backer we just assign them one").
 *
 * ── WHY A POOL, NOT A SHOPIFY INTEGRATION ──────────────────────────────────
 * The codes are made once, in Shopify, under one "Backer gift" discount (one
 * free item, shipping covered up to $10), each usable once. This backend never
 * talks to Shopify: it stores the list and hands codes out. The price of that
 * simplicity is that we can't see whether a code was REDEEMED — only Shopify
 * knows — which is fine for a thank-you.
 *
 * ── ONE CODE PER PERSON, KEYED ON EMAIL ────────────────────────────────────
 * `assignedEmail` (normalized) is the identity, for the reason
 * `schema/backerPortal.ts` gives: donor rows are per-book and can be merged,
 * the email is what the portal proves. Someone backing two cities is one
 * person and gets one gift. `assignedDonorId` is kept only for the desk's
 * display and is never the lookup key.
 *
 * ── THE CODES ARE WORTH MONEY ──────────────────────────────────────────────
 * Each one is a free item. They live in this table only — never in the repo,
 * a workflow input, or a log line. They are imported through the giving desk's
 * own screen (`backerGifts.importGiftCodes`, a named-power call site).
 */
export const backerGiftCodes = defineTable({
  /** The Shopify discount code the backer types at checkout. Unique. */
  code: v.string(),
  /** A second code for shipping, when Shopify can't put the shipping cover
   *  on the same discount as the free item. Absent when it can. */
  shippingCode: v.optional(v.string()),
  importedAt: v.number(),
  importedBy: v.optional(v.id("users")),
  /** Absent while the code is still in the pool. The pool query is
   *  `by_assignedAt` with `assignedAt === undefined`. */
  assignedAt: v.optional(v.number()),
  /** Normalized email of the backer it went to. */
  assignedEmail: v.optional(v.string()),
  assignedDonorId: v.optional(v.id("donors")),
  /** Stamped by the claim that precedes the gift email, so each code is
   *  mailed at most once whatever retries or double-clicks happen. */
  emailedAt: v.optional(v.number()),
})
  .index("by_code", ["code"])
  .index("by_assignedAt", ["assignedAt"])
  .index("by_assignedEmail", ["assignedEmail"]);

/**
 * The gift's settings — one row, edited on the desk's Gift codes screen. For
 * now only the store link the email and the portal send backers to. A setting
 * rather than an env var so the desk can change it without a deploy.
 */
export const backerGiftSettings = defineTable({
  /** `https://` link to the store. Absent: no "Choose your item" button. */
  shopUrl: v.optional(v.string()),
  updatedAt: v.number(),
  updatedBy: v.optional(v.id("users")),
});
