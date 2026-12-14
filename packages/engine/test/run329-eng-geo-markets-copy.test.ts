import { describe, expect, test } from "vitest";
import { cityBucketGeo } from "../src/geo.ts";

describe("eng-geo-markets-copy", () => {
  test("eng-geo-markets-copy", () => {
    const cfg = { cities: ["nyc"] }; const markets = cityBucketGeo.markets(cfg as never); (markets as string[]).push("sf"); expect(cfg.cities).toEqual(["nyc"]);
    const cfg2 = { cities: ["nyc", "sf"] }; expect(cityBucketGeo.markets(cfg2 as never)).toEqual(["nyc", "sf"]);
  });
});
