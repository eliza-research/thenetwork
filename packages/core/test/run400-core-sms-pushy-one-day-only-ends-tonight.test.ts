import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-one-day-only-ends-tonight", () => {
  test("core-sms-pushy-one-day-only-ends-tonight", () => {
    expect(styleViolations("One day only, coffee Saturday")).toContain("pushy"); expect(styleViolations("Ends tonight soon, coffee Saturday")).toContain("pushy"); expect(styleViolations("Expires soon, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy"); expect(styleViolations("one day onlytown coffee Saturday")).not.toContain("pushy");
  });
});
