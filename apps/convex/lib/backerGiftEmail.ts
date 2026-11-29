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
  /** The store, when `BACKER_GIFT_SHOP_URL` is configured. */
  shopUrl: string | null;
  portalUrl: string;
}

/** The store link backers are sent to, or null while it isn't configured. */
export function backerGiftShopUrl(): string | null {
  const url = process.env.BACKER_GIFT_SHOP_URL?.trim();
  return url ? url : null;
}

export function renderBackerGiftEmail(payload: BackerGiftEmailPayload): {
  subject: string;
  html: string;
} {
  const codes = payload.shippingCode
    ? emailParagraph(
        `Your gift code: ${emailCode(esc(payload.code), { size: 22 })}<br>` +
          `Your shipping code: ${emailCode(esc(payload.shippingCode), { size: 22 })}`,
        { margin: "0" },
      )
    : emailParagraph(emailCode(esc(payload.code), { letterSpacing: "2px" }), {
        margin: "0",
      });
  const howTo = payload.shippingCode
    ? "Enter both codes at checkout."
    : "Enter it at checkout.";

  return {
    subject: "A thank-you gift for backing Public Worship",
    html: emailShell(
      [
        emailHeading(`${esc(payload.firstName)}, this one's on us.`, { size: 26 }),
        emailParagraph(
          "Backing this work every month is a big deal, and we wanted to say thank you with something you can hold. " +
            `Pick one free item from our store, and we'll cover shipping up to $10. ${howTo}`,
          { margin: "0 0 16px" },
        ),
        emailPanel(codes, { margin: "0 0 20px" }),
        payload.shopUrl ? emailButton(payload.shopUrl, "Choose your item") : "",
        emailRule(),
        emailParagraph(
          `The code works once, so keep this email. It's also on your backer page: <a href="${esc(payload.portalUrl)}">${esc(payload.portalUrl)}</a>`,
          { size: 12, margin: "0" },
        ),
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  };
}
