import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-proxy", () => {
  test("plat-voip-proxy", () => {
    expect(isVoipLineType("proxy")).toBe(true);
    expect(isVoipLineType("proxy_number")).toBe(true);
    expect(isVoipLineType("proxynumber")).toBe(true);
    expect(isVoipLineType(" Proxy Number ")).toBe(true);
    expect(isVoipLineType("proxy-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
