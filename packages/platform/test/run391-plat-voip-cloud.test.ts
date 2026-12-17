import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-cloud", () => {
  test("plat-voip-cloud", () => {
    expect(isVoipLineType("cloud")).toBe(true);
    expect(isVoipLineType("cloud_number")).toBe(true);
    expect(isVoipLineType("cloudnumber")).toBe(true);
    expect(isVoipLineType(" Cloud Number ")).toBe(true);
    expect(isVoipLineType("cloud-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
