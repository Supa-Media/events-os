/**
 * The backer thank-you gift email: "here is your code for a free item".
 *
 * PURE — payload in, `{ subject, html }` out, like `backerWelcomeEmail.ts`, so
 * the copy is assertable without a database. Painted with `lib/emailShell.ts`.
 *
 * TRANSACTIONAL, not marketing: it delivers something the backer earned by
 * paying, so it carries no unsubscribe footer — the same call `givingComms.ts`
 * documents for receipts.
 */
import {
  emailButton,
  emailCode,
  emailHeading,
  emailPanel,
  emailParagraph,
  emailRule,
  emailShell,
} from "./emailShell";
import { escapeHtml } from "./html";

const esc = escapeHtml;

export interface BackerGiftEmailPayload {
  firstName: string;
  code: string;
  /** A separate shipping code, when Shopify needs one. */
  shippingCode: string | null;
  /** The store link set on the desk's Gift codes screen, or null. */
  shopUrl: string | null;
  portalUrl: string;
}

export interface GiftBlock {
  code: string;
  shippingCode: string | null;
  shopUrl: string | null;
}

/** The code(s) in a panel plus the store button — shared by the gift email
 *  and the welcome email, so the two can't describe the gift differently. */
export function giftCodeBlock(gift: GiftBlock): string {
  const codes = gift.shippingCode
    ? emailParagraph(
        `Your gift code: ${emailCode(esc(gift.code), { size: 22 })}<br>` +
          `Your shipping code: ${emailCode(esc(gift.shippingCode), { size: 22 })}`,
        { margin: "0" },
      )
    : emailParagraph(emailCode(esc(gift.code), { letterSpacing: "2px" }), {
        margin: "0",
      });
  return [
    emailPanel(codes, { margin: "0 0 20px" }),
    gift.shopUrl ? emailButton(gift.shopUrl, "Choose your item") : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** One line on what the gift is and how to use it. */
export function giftHowTo(gift: GiftBlock): string {
  return (
    "Pick one free item from our store, and we'll cover shipping up to $10. " +
    (gift.shippingCode ? "Enter both codes at checkout." : "Enter it at checkout.") +
    " It works once."
  );
}

export function renderBackerGiftEmail(payload: BackerGiftEmailPayload): {
  subject: string;
  html: string;
} {
  const gift: GiftBlock = {
    code: payload.code,
    shippingCode: payload.shippingCode,
    shopUrl: payload.shopUrl,
  };
  return {
    subject: "A thank-you gift for backing Public Worship",
    html: emailShell(
      [
        emailHeading(`${esc(payload.firstName)}, this one's on us.`, { size: 26 }),
        emailParagraph(
          "Backing this work every month is a big deal, and we wanted to say thank you with something you can hold. " +
            giftHowTo(gift),
          { margin: "0 0 16px" },
        ),
        giftCodeBlock(gift),
        emailRule(),
        emailParagraph(
          `Keep this email. The code is also on your backer page: <a href="${esc(payload.portalUrl)}">${esc(payload.portalUrl)}</a>`,
          { size: 12, margin: "0" },
        ),
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  };
}
