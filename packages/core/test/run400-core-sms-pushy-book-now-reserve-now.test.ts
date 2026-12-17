import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-book-now-reserve-now", () => {
  test("core-sms-pushy-book-now-reserve-now", () => {
    expect(styleViolations("Book now, coffee Saturday")).toContain("pushy"); expect(styleViolations("Reserve now soon, coffee Saturday")).toContain("pushy"); expect(styleViolations("Order today, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy"); expect(styleViolations("book nowtown coffee Saturday")).not.toContain("pushy");
  });
});
