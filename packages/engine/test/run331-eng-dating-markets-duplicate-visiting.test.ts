import { describe, expect, test } from "vitest";
import { datingMarkets } from "../src/packs/dating/profile.ts";

describe("eng-dating-markets-duplicate-visiting", () => {
  test("eng-dating-markets-duplicate-visiting", () => {
    expect(datingMarkets({ homeMarket: "nyc", visiting: ["sf", "sf", "la"] } as never)).toEqual(["sf", "la"]);
    expect(datingMarkets({ homeMarket: "nyc", visiting: [] } as never)).toEqual(["nyc"]);
  });
});
