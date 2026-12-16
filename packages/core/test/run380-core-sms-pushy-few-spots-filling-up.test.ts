import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-pushy-few-spots-filling-up", () => {
  test("core-sms-pushy-few-spots-filling-up", () => {
    expect(styleViolations("Few spots left, coffee Saturday")).toContain("pushy"); expect(styleViolations("Filling up fast, coffee Saturday")).toContain("pushy"); expect(styleViolations("Now or never, coffee Saturday")).toContain("pushy"); expect(styleViolations("Time is running out, coffee Saturday")).toContain("pushy");
    expect(styleViolations("Act now")).toContain("pushy"); expect(styleViolations("A few of us Saturday")).not.toContain("pushy"); expect(styleViolations("See you Saturday")).not.toContain("pushy");
  });
});
