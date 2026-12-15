import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-non-voip", () => {
  test("plat-voip-non-voip", () => {
    expect(isVoipLineType("non-voip")).toBe(false);
    expect(isVoipLineType("not voip")).toBe(false);
    expect(isVoipLineType("voip")).toBe(true);
    expect(isVoipLineType("non-fixed-voip")).toBe(true);
  });
});
