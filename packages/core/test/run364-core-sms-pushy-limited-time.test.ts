import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-limited-time", () => {
  test("core-sms-pushy-limited-time", () => {
    expect(styleViolations("Limited time only, do not miss out")).toContain("pushy"); expect(styleViolations("free money, claim now")).toContain("pushy"); expect(styleViolations("hurry, offer ends soon")).toContain("pushy");
    expect(styleViolations("act now")).toContain("pushy"); expect(styleViolations("See you at the park on Saturday")).not.toContain("pushy");
  });
});
