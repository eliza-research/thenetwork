import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-attribution-mc-code-snake", () => {
  test("plat-attribution-mc-code-snake", () => {
    expect(parseAttribution({ mc_code: "spring" })).toEqual({ mcCode: "spring" });
    expect(parseAttribution({ mcCode: "spring" })).toEqual({ mcCode: "spring" });
    expect(parseAttribution({ mc_code: "spring", mcCode: "fall" })).toBe("invalid");
    expect(parseAttribution({ mcCode: "fall", mc_code: "spring" })).toBe("invalid");
    expect(parseAttribution({ mc_code: "spring", mcCode: "spring" })).toEqual({ mcCode: "spring" });
  });
});
