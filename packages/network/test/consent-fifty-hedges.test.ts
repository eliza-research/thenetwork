import { describe, expect, test } from "vitest";
import { consentOf, parseYesNo } from "../src/classify.ts";

describe("consent fifty-fifty hedges", () => {
  const hedges = ["50/50", "it's up in the air", "i need to think"];
  for (const text of hedges) {
    test(`"${text}" reads as unclear`, () => {
      expect(parseYesNo(text), text).toBe("unclear");
      expect(consentOf(text).why).toBe("hedged");
    });
  }

  test("a settled yes beside the hedge words still reads yes", () => {
    expect(parseYesNo("no need to think, i'm in")).toBe("yes");
  });
});
