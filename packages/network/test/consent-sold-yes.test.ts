import { describe, expect, test } from "vitest";
import { consentOf, parseYesNo } from "../src/classify.ts";

describe("consent sold and sign-up yeses", () => {
  const yeses = ["i'm sold", "im sold", "mark me down", "put me down", "done deal"];
  for (const text of yeses) {
    test(`"${text}" reads as a yes`, () => {
      expect(parseYesNo(text), text).toBe("yes");
      expect(consentOf(text).why).toBe("affirm");
    });
  }

  test("sold out is not a yes", () => {
    expect(parseYesNo("the tickets sold out")).toBe("unclear");
    expect(parseYesNo("mark my words")).toBe("unclear");
  });
});
