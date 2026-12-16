import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-voip-masked", () => {
  test("plat-voip-masked", () => {
    expect(isVoipLineType("masked")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
