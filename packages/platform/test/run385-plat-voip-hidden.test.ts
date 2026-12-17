import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-hidden", () => {
  test("plat-voip-hidden", () => {
    expect(isVoipLineType("hidden")).toBe(true);
    expect(isVoipLineType("hidden_number")).toBe(true);
    expect(isVoipLineType("hiddennumber")).toBe(true);
    expect(isVoipLineType(" Hidden Number ")).toBe(true);
    expect(isVoipLineType("hidden-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
