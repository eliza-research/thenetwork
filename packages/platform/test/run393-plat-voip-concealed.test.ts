import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-concealed", () => {
  test("plat-voip-concealed", () => {
    expect(isVoipLineType("concealed")).toBe(true);
    expect(isVoipLineType("concealed_number")).toBe(true);
    expect(isVoipLineType("concealednumber")).toBe(true);
    expect(isVoipLineType(" Concealed Number ")).toBe(true);
    expect(isVoipLineType("concealed-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
