import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations bare phone numbers", () => {
  it("flags bare 10-digit and 1-prefixed numbers", () => {
    expect(styleViolations("Call me at 2125550102")).toContain("contact_details");
    expect(styleViolations("Call me at +12125550102")).toContain("contact_details");
    expect(styleViolations("Call me at 12125550102")).toContain("contact_details");
    expect(styleViolations("Call me at 212-555-0102")).toContain("contact_details");
  });
  it("does not flag times, dates, or longer digit runs", () => {
    expect(styleViolations("Meet at 7:30 on 12/25/2026")).not.toContain("contact_details");
    expect(styleViolations("Order 123456789012")).not.toContain("contact_details");
    expect(styleViolations("See you at 7")).not.toContain("contact_details");
  });
});
