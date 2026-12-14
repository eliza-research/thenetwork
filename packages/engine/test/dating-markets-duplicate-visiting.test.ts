import { describe, expect, test } from "vitest";
import { datingMarkets } from "../src/packs/dating/profile.ts";

const profile = (over: Record<string, unknown>) => ({
  homeMarket: "nyc", visiting: [], scope: { mode: "radius", miles: 10 }, ...over,
}) as never;

describe("datingMarkets duplicate visiting markets", () => {
  test("a repeated visiting market appears once", () => {
    expect(datingMarkets(profile({ visiting: ["nyc", "nyc", "sf", "sf"] }))).toEqual(["nyc", "sf"]);
  });

  test("multi-city scopes and the home fallback keep their markets", () => {
    expect(datingMarkets(profile({
      scope: { mode: "multi", markets: ["sf", "nyc", "sf"] }, visiting: ["la", "nyc"],
    }))).toEqual(["la", "nyc", "sf"]);
    expect(datingMarkets(profile({}))).toEqual(["nyc"]);
  });
});
