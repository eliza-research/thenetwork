import { describe, expect, test } from "vitest";
import { consentOf, parseYesNo } from "../src/classify.ts";

describe("consent dice and chance refusals", () => {
  const nos = ["no dice", "not a chance"];
  for (const text of nos) {
    test(`"${text}" reads as a no`, () => {
      expect(parseYesNo(text), text).toBe("no");
      expect(consentOf(text).why).toBe("refusal");
    });
  }

  test("refusing to miss it is not a refusal", () => {
    expect(parseYesNo("not a chance i'd miss it")).not.toBe("no");
    expect(parseYesNo("no way i'd miss it")).toBe("yes");
  });
});
