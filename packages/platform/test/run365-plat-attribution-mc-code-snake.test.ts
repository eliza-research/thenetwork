import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-attribution-mc-code-snake", () => {
  test("plat-attribution-mc-code-snake", () => {
    expect(parseAttribution({ mc_code: "spring" })).toEqual({ mcCode: "spring" });
    expect(parseAttribution({ mcCode: "spring" })).toEqual({ mcCode: "spring" });
  });
});
