import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-attribution-desire-lane-snake", () => {
  test("plat-attribution-desire-lane-snake", () => {
    expect(parseAttribution({ desire_lane: "spring" })).toEqual({ desireLane: "spring" });
    expect(parseAttribution({ desireLane: "spring" })).toEqual({ desireLane: "spring" });
  });
});
