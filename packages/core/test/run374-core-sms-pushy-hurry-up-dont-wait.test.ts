import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-hurry-up-dont-wait", () => {
  test("core-sms-pushy-hurry-up-dont-wait", () => {
    expect(styleViolations("Hurry-up, coffee Saturday")).toContain("pushy"); expect(styleViolations("Don’t wait, coffee Saturday")).toContain("pushy"); expect(styleViolations("It won’t last, coffee Saturday")).toContain("pushy"); expect(styleViolations("Don't wait, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("Wait for me Saturday, last train at nine")).not.toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
    expect(styleViolations("Dont wait, coffee Saturday")).toContain("pushy");
    expect(styleViolations("It wont last, coffee Saturday")).toContain("pushy");
    expect(styleViolations("You wont believe this")).toContain("pushy");
  });
});
