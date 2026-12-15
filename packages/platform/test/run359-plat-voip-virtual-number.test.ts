import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-virtual-number", () => {
  test("plat-voip-virtual-number", () => {
    expect(isVoipLineType("virtual_number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
