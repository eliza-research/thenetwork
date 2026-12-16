import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations phone forms", () => {
  it("flags parenthesized and slash-separated numbers", () => {
    expect(styleViolations("Call me at (212) 555-0102")).toContain("contact_details");
    expect(styleViolations("Call me at 212/555/0102")).toContain("contact_details");
    expect(styleViolations("Call me at 212-555-0102")).toContain("contact_details");
  });
  it("does not flag a time or a date", () => {
    expect(styleViolations("Meet at 7:30 on 12/25/2026")).not.toContain("contact_details");
  });
});
