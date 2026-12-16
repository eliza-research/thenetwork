import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-hurry-while-supplies-last", () => {
  test("core-sms-pushy-hurry-while-supplies-last", () => {
    expect(styleViolations("Hurry, coffee Saturday")).toContain("pushy"); expect(styleViolations("While supplies last")).toContain("pushy"); expect(styleViolations("Spots are filling for Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
  });
});
