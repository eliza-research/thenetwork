import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-hurry-in-closing-soon", () => {
  test("core-sms-pushy-hurry-in-closing-soon", () => {
    expect(styleViolations("Hurry in, coffee Saturday")).toContain("pushy"); expect(styleViolations("Closing soon soon, coffee Saturday")).toContain("pushy"); expect(styleViolations("Don't wait, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
    expect(styleViolations("Hurry into town, coffee Saturday")).not.toContain("pushy");
    expect(styleViolations("Don’t wait, coffee Saturday")).toContain("pushy");
  });
});
