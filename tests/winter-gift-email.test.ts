import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkCampaignHtml, htmlToPlainText } from "../src/lib/marketing/html-email";
import { parseContactPaste } from "../src/lib/marketing/import";
import { unknownMergeFields } from "../src/lib/marketing/message";
import { WINTER_GIFT_PROMOTION } from "../src/lib/promotions";

describe.each(["customers", "fleet", "fleet-contacts"])("winter gift email for %s", (version) => {
  const html = readFileSync(`docs/emails/winter-gift-2026-${version}.html`, "utf8");
  const plain = readFileSync(`docs/emails/winter-gift-2026-${version}.txt`, "utf8");

  it("passes the checks the campaign screen applies", () => {
    expect(checkCampaignHtml(html)).toEqual([]);
    expect(unknownMergeFields(html)).toEqual([]);
  });

  it("quotes the code and prices the booking page will charge", () => {
    const text = htmlToPlainText(html);
    expect(text).toContain(WINTER_GIFT_PROMOTION.code);
    expect(html.split(`offer=${WINTER_GIFT_PROMOTION.code}`)).toHaveLength(3);
    for (const cents of [39_900, 49_900, 89_900, 99_900]) {
      const price = `$${((cents * 0.8) / 100).toFixed(2)}`;
      expect(text).toContain(price);
      expect(plain).toContain(price);
    }
  });
});

describe("date column in a contact paste", () => {
  it("reads one date per contact", () => {
    const { contacts, errors } = parseContactPaste("first name\temail\tdate\nAnn\tann@example.com\t2026-11-03");
    expect(errors).toEqual([]);
    expect(contacts[0]).toMatchObject({ firstName: "Ann", email: "ann@example.com", metOn: "2026-11-03" });
  });

  it("rejects a date that is not a real day", () => {
    const { contacts, errors } = parseContactPaste("first name\temail\tdate\nAnn\tann@example.com\t2026-02-31");
    expect(contacts).toEqual([]);
    expect(errors).toHaveLength(1);
  });
});
