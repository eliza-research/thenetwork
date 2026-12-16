import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-dont-miss-out", () => {
  test("core-sms-pushy-dont-miss-out", () => {
    expect(styleViolations("Don't miss out on Saturday")).toContain("pushy"); expect(styleViolations("This expires soon")).toContain("pushy"); expect(styleViolations("Only today: coffee")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
  });
});
