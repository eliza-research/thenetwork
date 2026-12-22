import { describe, expect, test } from "vitest";
import { extractSmsAttribution } from "../src/attribution-tag.ts";

describe("extractSmsAttribution trailing punctuation", () => {
  test("a sentence-ending period after the tag does not hide the attribution", () => {
    const extracted = extractSmsAttribution("join slop [ref:nyc-qr-01].");
    expect(extracted.cleanedText).toBe("join slop.");
    expect(extracted.attribution).toMatchObject({ entrySurface: "sms", ref: "nyc-qr-01" });
  });

  test("a comma after a parenthesised tag keeps the rest of the message", () => {
    const extracted = extractSmsAttribution("join slop (ref: nyc-qr-01), thanks");
    expect(extracted.cleanedText).toBe("join slop, thanks");
    expect(extracted.attribution).toMatchObject({ entrySurface: "sms", ref: "nyc-qr-01" });
  });

  test("punctuation glued to more text is not a tag boundary", () => {
    const text = "join slop [ref:nyc-qr-01].xyz";
    expect(extractSmsAttribution(text)).toEqual({ cleanedText: text });
  });
});
