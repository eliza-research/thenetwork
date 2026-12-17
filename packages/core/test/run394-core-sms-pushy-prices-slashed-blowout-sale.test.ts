import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-prices-slashed-blowout-sale", () => {
  test("core-sms-pushy-prices-slashed-blowout-sale", () => {
    expect(styleViolations("Prices slashed, coffee Saturday")).toContain("pushy"); expect(styleViolations("Blowout sale soon, coffee Saturday")).toContain("pushy"); expect(styleViolations("Won't last, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
  });
});
