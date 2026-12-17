import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-today-only-final-hours", () => {
  test("core-sms-pushy-today-only-final-hours", () => {
    expect(styleViolations("Today only, coffee Saturday")).toContain("pushy"); expect(styleViolations("Final hours soon, coffee Saturday")).toContain("pushy"); expect(styleViolations("This weekend only, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
  });
});
