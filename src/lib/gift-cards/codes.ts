import { randomBytes } from "crypto";

/**
 * Gift card codes: 16 characters from a 31-letter alphabet with nothing that
 * reads two ways (no 0/O, 1/I/L), about 79 bits — far past guessing, even
 * before the balance check is rate-limited. Stored normalized (upper case, no
 * separators) and shown in groups of four.
 */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const GIFT_CARD_CODE_LENGTH = 16;

export function generateGiftCardCode(): string {
  const bytes = randomBytes(GIFT_CARD_CODE_LENGTH * 2);
  let out = "";
  // Rejection sampling keeps every letter equally likely (256 is not a
  // multiple of 31).
  for (const byte of bytes) {
    if (byte >= 248) continue;
    out += ALPHABET[byte % ALPHABET.length];
    if (out.length === GIFT_CARD_CODE_LENGTH) return out;
  }
  return generateGiftCardCode();
}

/**
 * What a person typed, reduced to the stored form: spaces and dashes removed,
 * case ignored. Returns null when it cannot be a code, so a typo fails before
 * any lookup is spent on it.
 */
export function normalizeGiftCardCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.toUpperCase().replace(/[\s-]/g, "");
  if (cleaned.length !== GIFT_CARD_CODE_LENGTH) return null;
  for (const ch of cleaned) if (!ALPHABET.includes(ch)) return null;
  return cleaned;
}

/** ABCD-EFGH-JKLM-NPQR */
export function formatGiftCardCode(code: string): string {
  return code.match(/.{1,4}/g)?.join("-") ?? code;
}

/** Last four only, for lists and staff-facing summaries. */
export function maskGiftCardCode(code: string): string {
  return `••••-${code.slice(-4)}`;
}
