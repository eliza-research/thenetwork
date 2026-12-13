import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations pushy boundaries", () => {
  test("substring lookalikes are not pressure phrases", () => {
    expect(styleViolations("The exact now is fine for the meetup.")).not.toContain("pushy");
    expect(styleViolations("Act now to claim your spot.")).toContain("pushy");
    expect(styleViolations("Last chance to join us.")).toContain("pushy");
  });
});
