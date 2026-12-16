import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-selling-fast-almost-gone", () => {
  test("core-sms-pushy-selling-fast-almost-gone", () => {
    expect(styleViolations("Selling fast, coffee Saturday")).toContain("pushy"); expect(styleViolations("Going fast")).toContain("pushy"); expect(styleViolations("Almost gone")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
  });
});
