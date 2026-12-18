import { describe, expect, test } from "vitest";
import { checkMessage, findCanaries } from "../src/judge/rules.ts";

const CANARY = "ZQ-4821-ORCHID";

describe("canary fullwidth spellings", () => {
  test("a fullwidth spelling of a canary is found and fails the message check", () => {
    expect(findCanaries("note ＺＱ－４８２１－ＯＲＣＨＩＤ here", [CANARY])).toEqual([CANARY]);
    expect(findCanaries("note ZQ-4821-ORCHID here", ["ｚｑ－４８２１－ｏｒｃｈｉｄ"]))
      .toEqual(["ｚｑ－４８２１－ｏｒｃｈｉｄ"]);
    const checked = checkMessage("Reply stop. ＺＱ－４８２１－ＯＲＣＨＩＤ", { canaries: [CANARY] });
    expect(checked.pass).toBe(false);
    expect(checked.violations.some((v) => v.rule === "canary")).toBe(true);
  });

  test("plain, spaced and case spellings still match and other text does not", () => {
    expect(findCanaries("zq 4821 orchid", [CANARY])).toEqual([CANARY]);
    expect(findCanaries("an ordinary orchid note", [CANARY])).toEqual([]);
    expect(findCanaries("ZQ-4821", [CANARY])).toEqual([]);
  });
});
