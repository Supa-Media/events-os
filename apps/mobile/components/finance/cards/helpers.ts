/**
 * Small display helpers shared by the manager + member Cards views. Every card
 * value comes from a `CardSummary` (`api.cards.listCards` / `api.cards.myCard`);
 * these turn the raw fields into the prototype's labels + badge tones. Money is
 * integer cents — formatted only at the leaves via `formatCents`.
 */
import type { FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { api } from "@events-os/convex/_generated/api";
import type { CardStatus, CardType } from "@events-os/shared";
import { RECEIPT_GRACE_DAYS } from "@events-os/shared";
import type { BadgeTone, IconName } from "../../ui";

/** The read projection both card views render. */
export type CardSummary = FunctionReturnType<typeof api.cards.listCards>[number];
/** One row of the caller's own outstanding personal-charge repayments — the
 *  "You owe Public Worship" data source shared by `OwedBanner` + the per-charge
 *  list in `MemberCardsView` (D4). */
export type MyRepayment = FunctionReturnType<
  typeof api.cards.myPersonalRepayments
>[number];
/** A card request (WP-C.1) — the shape `myCardRequest` / `listCardRequests`
 *  both return. */
export type CardRequestSummary = FunctionReturnType<
  typeof api.cards.listCardRequests
>[number];

const DAY_MS = 24 * 60 * 60 * 1000;

/** "virtual" → "Virtual". */
export function cardTypeLabel(type: CardType): string {
  return type === "physical" ? "Physical" : "Virtual";
}

/** "•••• •••• •••• 4821" (placeholder dots until Increase fills in a last4). */
export function maskedNumber(last4: string | null): string {
  return `•••• •••• •••• ${last4 ?? "••••"}`;
}

/** "exp 07/29" from a validity end, or the placeholder when open-ended. */
export function expLabel(validUntil: number | null): string {
  if (validUntil == null) return "exp ••/••";
  const d = new Date(validUntil);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yy = String(d.getFullYear()).slice(-2);
  return `exp ${mm}/${yy}`;
}

/** `Jul 17` in the finance timezone. */
export function shortDate(ts: number): string {
  return new Date(ts).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "America/New_York",
  });
}

/** Whole days from `now` until `ts` (negative once past). */
export function daysUntil(ts: number, now = Date.now()): number {
  return Math.ceil((ts - now) / DAY_MS);
}

type StatusChip = { label: string; tone: BadgeTone; icon?: IconName };

/** An Increase-source card with no Increase card behind it: issuance never
 *  reached Increase, so it can't be charged or revealed. A legacy (Relay)
 *  row is never "unlinked" in this sense — it was never meant to have one. */
export function isUnlinkedIncreaseCard(card: {
  source: string;
  linkedToIncrease: boolean;
}): boolean {
  return card.source !== "legacy" && !card.linkedToIncrease;
}

/** The lifecycle badge shown in the cardholders table + member header. A
 *  `"locked"` card the CARDHOLDER self-froze (`frozenByHolder`) reads
 *  "Frozen" (danger tone — suspected foul play) rather than the generic
 *  manager/receipt "Locked" (warn tone). An `unlinked` card (see
 *  `isUnlinkedIncreaseCard`) reads "Not set up" rather than "Active": it
 *  can't be used, and calling it active is what left a holder asking whether
 *  they had to activate it. */
export function cardStatusBadge(
  status: CardStatus,
  frozenByHolder = false,
  unlinked = false,
): StatusChip {
  if (unlinked && status !== "canceled") {
    return { label: "Not set up", tone: "warn", icon: "alert-circle" };
  }
  switch (status) {
    case "locked":
      return frozenByHolder
        ? { label: "Frozen", tone: "danger", icon: "shield-off" }
        : { label: "Locked", tone: "warn", icon: "lock" };
    case "canceled":
      return { label: "Canceled", tone: "neutral", icon: "slash" };
    default:
      return { label: "Active", tone: "success", icon: "check" };
  }
}

/**
 * The receipts column: a card is "on the hook" once it has an active grace
 * window (`receiptGraceEndsAt`). Past due (or already locked) reads danger/warn;
 * still inside the {@link RECEIPT_GRACE_DAYS}-day window shows the countdown.
 */
export function receiptStatus(card: CardSummary): StatusChip {
  const grace = card.receiptGraceEndsAt;
  if (grace == null && card.status !== "locked") {
    return { label: "Up to date", tone: "success", icon: "check" };
  }
  if (card.status === "locked" || (grace != null && grace <= Date.now())) {
    return { label: "Receipt overdue", tone: "warn", icon: "flag" };
  }
  const days = grace != null ? daysUntil(grace) : RECEIPT_GRACE_DAYS;
  return { label: `Receipt due · ${days}d`, tone: "warn", icon: "flag" };
}

/** True once a card is "on the hook" for a receipt (drives the manager tile). */
export function hasReceiptDue(card: CardSummary): boolean {
  return card.receiptGraceEndsAt != null || card.status === "locked";
}

/**
 * The Trained ✓ / Needs training chip for a card-prerequisite state (the
 * org-wide "finish this Academy course before a card" gate). Returns `null`
 * when there's no effective gate (`prerequisiteMet == null` — none configured,
 * or the configured course fails open), so callers render nothing.
 */
export function trainingBadge(
  prerequisiteMet: boolean | null | undefined,
): StatusChip | null {
  if (prerequisiteMet == null) return null;
  return prerequisiteMet
    ? { label: "Trained", tone: "success", icon: "award" }
    : { label: "Needs training", tone: "warn", icon: "book-open" };
}

/** "45" → "45s"; "125" → "3m" (rounds up so the holder never retries a beat
 *  early). Used to turn `revealCardDetails`'s `retryAfterSeconds` into a
 *  readable "try again in …" string. */
export function formatRetryAfter(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  return `${Math.ceil(seconds / 60)}m`;
}

/**
 * `revealCardDetails` throws `ConvexError({ code: "RATE_LIMITED", message,
 * retryAfterSeconds })` once the 5/hour cap is hit (`cards.ts`). Rewrite that
 * into a precise "try again in Xs/Xm" message for the toast; every other error
 * (FORBIDDEN, NOT_CONFIGURED, ILLEGAL_STATE, a network failure) passes through
 * unchanged — `lib/errors.ts`'s `errorMessage` already reads its `.message`.
 */
export function toFriendlyRevealError(err: unknown): unknown {
  if (err instanceof ConvexError) {
    const data = err.data as
      | { code?: string; message?: string; retryAfterSeconds?: number }
      | undefined;
    if (data?.code === "RATE_LIMITED" && typeof data.retryAfterSeconds === "number") {
      return new ConvexError({
        ...data,
        message: `Too many attempts to view card details — try again in ${formatRetryAfter(
          data.retryAfterSeconds,
        )}.`,
      });
    }
  }
  return err;
}

const STATUS_EMAIL_NOUN: Record<
  NonNullable<CardSummary["lastStatusEmail"]>["event"],
  string
> = {
  locked_manager: "Lock",
  locked_receipt: "Receipt lock",
  unlocked_manager: "Unlock",
  unlocked_receipt: "Unlock",
  canceled: "Cancel",
};

/** `Nov 23, 10:23 PM` in the finance timezone. */
function shortDateTime(ts: number): string {
  return new Date(ts).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  });
}

/** What the cardholder was told about their card's last lock/unlock/cancel,
 *  for the manager's Cards list: a short line under the status chip plus the
 *  full sentence for its tooltip / screen reader. Null when no such email has
 *  been recorded. */
export function statusEmailNote(
  email: CardSummary["lastStatusEmail"],
): { short: string; full: string; ok: boolean } | null {
  if (!email) return null;
  const noun = STATUS_EMAIL_NOUN[email.event];
  const when = shortDateTime(email.at);
  switch (email.outcome) {
    case "sent":
      return {
        short: `Emailed ${shortDate(email.at)}`,
        full: `${noun} email sent ${when}${email.to ? ` to ${email.to}` : ""}`,
        ok: true,
      };
    case "no_address":
      return {
        short: "Not emailed",
        full: `${noun} email not sent ${when}: no email address on file`,
        ok: false,
      };
    default:
      return {
        short: "Email failed",
        full: `${noun} email failed ${when}${email.to ? ` (to ${email.to})` : ""}`,
        ok: false,
      };
  }
}
