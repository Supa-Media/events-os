/**
 * Parsing the backer gift codes the giving desk pastes in from Shopify.
 * Shared so the desk's screen can show "100 codes ready" (or what's wrong)
 * while pasting, with the same rules the server applies on import
 * (`apps/convex/backerGifts.ts#importGiftCodes`).
 */

/** The most codes one import takes — a batch from Shopify is ~100. */
export const MAX_IMPORT_CODES = 500;

const CODE_SHAPE = /^[A-Za-z0-9_-]{4,64}$/;

export interface GiftCodeLine {
  code: string;
  shippingCode?: string;
}

/**
 * Parse what the desk pasted: one code per line, optionally a second column
 * (comma or tab) holding a separate shipping code. A `code` header line and
 * blank lines are skipped; repeats within the paste collapse. Anything that
 * doesn't look like a code is refused with its line number, rather than
 * guessed at — a mangled code is a backer whose gift doesn't work.
 */
export function parseGiftCodeLines(text: string): GiftCodeLine[] {
  const out: GiftCodeLine[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const [code, shippingCode, ...rest] = line
      .split(/[,\t]/)
      .map((c) => c.trim().replace(/^"|"$/g, ""));
    if (i === 0 && code.toLowerCase() === "code") return; // CSV header
    if (rest.some((c) => c.length > 0)) {
      throw new Error(`Line ${i + 1}: expected "code" or "code,shippingCode".`);
    }
    if (!CODE_SHAPE.test(code)) {
      throw new Error(`Line ${i + 1}: "${code}" doesn't look like a discount code.`);
    }
    if (shippingCode && !CODE_SHAPE.test(shippingCode)) {
      throw new Error(
        `Line ${i + 1}: "${shippingCode}" doesn't look like a discount code.`,
      );
    }
    const key = code.toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(shippingCode ? { code, shippingCode } : { code });
  });
  return out;
}

