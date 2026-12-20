import { describe, expect, test } from "vitest";
import { consentOf, parseYesNo } from "../src/classify.ts";

describe("consent emphatic yeses", () => {
  const yeses = ["i'm so in", "im so in", "it's a date", "its a date", "you bet"];
  for (const text of yeses) {
    test(`"${text}" reads as a yes`, () => {
      expect(parseYesNo(text), text).toBe("yes");
      expect(consentOf(text).why).toBe("affirm");
    });
  }

  test("date as a noun is not a yes", () => {
    expect(parseYesNo("what's the date")).toBe("unclear");
    expect(parseYesNo("the date is friday")).toBe("unclear");
    expect(parseYesNo("it's a dateline")).toBe("unclear");
  });
});
