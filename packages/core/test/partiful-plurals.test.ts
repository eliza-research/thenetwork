import { describe, expect, test } from "vitest";
import { scrubPartifulTelecomCopy } from "../src/externalEvents.ts";
describe("scrubPartifulTelecomCopy plurals", () => {
  test("plural adult, gambling and cannabis terms are scrubbed", () => {
    const out = scrubPartifulTelecomCopy("strip clubs, casinos and dispensaries");
    expect(out.text).not.toContain("strip clubs");
    expect(out.text).not.toContain("casinos");
    expect(out.text).not.toContain("dispensaries");
    expect(out.scrubbedTerms).toEqual(expect.arrayContaining(["adult_content", "gambling", "cannabis"]));
    expect(scrubPartifulTelecomCopy("book clubs and museums").text).toBe("book clubs and museums");
  });
});
