import { describe, expect, test } from "vitest";
import { peonWhereText } from "../src/packs/business/copy.ts";

describe("peonWhereText: a blank area does not leave a dangling \"in\"", () => {
  test("a blank area falls back to the market", () => {
    expect(peonWhereText("hybrid", "", "new_york")).toBe("hybrid in new york");
    expect(peonWhereText("onsite", "   ", "sf")).toBe("onsite in sf");
  });

  test("with no area or market the mode stands alone", () => {
    expect(peonWhereText("onsite", undefined, undefined)).toBe("onsite");
    expect(peonWhereText(undefined, "", "")).toBe("onsite");
  });

  test("a stated area and remote still read as before", () => {
    expect(peonWhereText("hybrid", "park_slope", "new_york")).toBe("hybrid in park slope");
    expect(peonWhereText("remote", "", "")).toBe("remote");
  });
});
