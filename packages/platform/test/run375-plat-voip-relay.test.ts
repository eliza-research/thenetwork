import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-relay", () => {
  test("plat-voip-relay", () => {
    expect(isVoipLineType("relay")).toBe(true);
    expect(isVoipLineType("relay_number")).toBe(true);
    expect(isVoipLineType("relaynumber")).toBe(true);
    expect(isVoipLineType(" Relay Number ")).toBe(true);
    expect(isVoipLineType("relay-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
