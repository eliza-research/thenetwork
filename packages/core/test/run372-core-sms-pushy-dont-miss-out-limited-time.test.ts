import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-dont-miss-out-limited-time", () => {
  test("core-sms-pushy-dont-miss-out-limited-time", () => {
    expect(styleViolations("Don't miss out, coffee Saturday")).toContain("pushy"); expect(styleViolations("Limited time, coffee Saturday")).toContain("pushy"); expect(styleViolations("Spots are filling, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
    expect(styleViolations("Limited-time offer, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Don’t miss out, coffee Saturday")).toContain("pushy");
    expect(styleViolations("You won’t believe this")).toContain("pushy");
    expect(styleViolations("A limited timeframe works for me")).not.toContain("pushy");
  });
});
