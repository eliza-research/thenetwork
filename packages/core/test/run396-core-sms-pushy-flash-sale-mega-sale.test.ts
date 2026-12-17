import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-flash-sale-mega-sale", () => {
  test("core-sms-pushy-flash-sale-mega-sale", () => {
    expect(styleViolations("Flash sale, coffee Saturday")).toContain("pushy"); expect(styleViolations("Mega sale soon, coffee Saturday")).toContain("pushy"); expect(styleViolations("Clearance event, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
    expect(styleViolations("Omega sale, coffee Saturday")).not.toContain("pushy");
    expect(styleViolations("A mega sale soon")).toContain("pushy");
  });
});
