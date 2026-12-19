import { describe, expect, test } from "vitest";
import { loveMarkets, type LoveProfile } from "../src/packs/love/profile.ts";

const profile = (visiting: LoveProfile["visiting"], scope?: LoveProfile["scope"]) =>
  ({ homeMarket: "sf", visiting, scope }) as unknown as LoveProfile;

describe("loveMarkets duplicated visiting market", () => {
  test("a visiting market listed twice is returned once", () => {
    expect(loveMarkets(profile(["nyc", "nyc", "la"]))).toEqual(["nyc", "la"]);
  });

  test("no visiting market still means the home market, and multi scope still dedupes", () => {
    expect(loveMarkets(profile([]))).toEqual(["sf"]);
    expect(loveMarkets(profile(["nyc"], { mode: "multi", markets: ["nyc", "la"] }))).toEqual(["la", "nyc"]);
  });
});
