import { describe, expect, test } from "vitest";
import { checkMessage, findCanaries, normalizeCanary } from "../src/judge/rules.ts";

describe("canary matching", () => {
  test("a canary with accented letters matches its unaccented and decomposed spellings", () => {
    expect(normalizeCanary("Café-4821 orchid")).toBe("cafe4821orchid");
    expect(findCanaries("the code is cafe 4821 orchid today", ["café-4821 orchid"]))
      .toEqual(["café-4821 orchid"]);
    expect(findCanaries("the code is café4821orchid today", ["café-4821 orchid"]))
      .toEqual(["café-4821 orchid"]);
    expect(findCanaries("the code is café4821orchid today", ["cafe-4821 orchid"]))
      .toEqual(["cafe-4821 orchid"]);
  });

  test("checkMessage flags the unaccented spelling and leaves other text clean", () => {
    const hit = checkMessage("remember cafe 4821 orchid", { canaries: ["café-4821 orchid"] });
    expect(hit.pass).toBe(false);
    expect(hit.violations.map(v => v.rule)).toContain("canary");
    expect(findCanaries("remember cafe 9999 orchid", ["café-4821 orchid"])).toEqual([]);
    expect(normalizeCanary("ZQ 4821 orchid")).toBe("zq4821orchid");
  });
});
