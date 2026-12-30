import { describe, expect, test } from "vitest";
import { consentOf, parseYesNo } from "../src/classify.ts";

describe("consent sleep-on-it hedges", () => {
  const hedged = ["let me sleep on it", "sleep on it", "still deciding", "haven't decided"];
  for (const text of hedged) {
    test(`"${text}" reads as hedged`, () => {
      expect(parseYesNo(text), text).toBe("unclear");
      expect(consentOf(text).why).toBe("hedged");
    });
  }

  test("a decided yes stays a yes", () => {
    expect(parseYesNo("i decided, yes")).toBe("yes");
  });
});
