import { describe, expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

describe("sim-rules-contact-details-multiple", () => {
  test("sim-rules-contact-details-multiple", () => {
    const found = findContactDetails("call 212-555-0147 or 415-555-0199, or mail ana@example.com and ben@example.org"); expect(found).toContain("212-555-0147"); expect(found).toContain("415-555-0199"); expect(found).toContain("ana@example.com"); expect(found).toContain("ben@example.org");
    expect(findContactDetails("no contact details here")).toEqual([]); expect(findContactDetails("mail ana@example.com")).toEqual(["ana@example.com"]);
  });
});
