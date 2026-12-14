import { describe, expect, test } from "vitest";
import { makeRadiusGeo } from "../src/packs/dating/geo.ts";

describe("eng-radius-geo-markets-copy", () => {
  test("eng-radius-geo-markets-copy", () => {
    const cfg = { cities: ["nyc"] }; const markets = makeRadiusGeo({} as never).markets(cfg as never); (markets as string[]).push("sf"); expect(cfg.cities).toEqual(["nyc"]);
    const cfg2 = { cities: ["nyc", "sf"] }; expect(makeRadiusGeo({} as never).markets(cfg2 as never)).toEqual(["nyc", "sf"]);
  });
});
