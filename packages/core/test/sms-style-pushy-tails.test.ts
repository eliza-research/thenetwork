import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations pushy tails", () => {
  it("flags pressure phrases like act now", () => {
    expect(styleViolations("Hurry up, limited time to reply")).toContain("pushy");
    expect(styleViolations("Don't miss out — act fast")).toContain("pushy");
    expect(styleViolations("Only 2 spots left, expires soon")).toContain("pushy");
  });
  it("controls: calm copy stays clean", () => {
    expect(styleViolations("No rush at all, reply whenever")).toEqual([]);
    expect(styleViolations("Want me to open a few screened local spots?")).not.toContain("pushy");
  });
});
