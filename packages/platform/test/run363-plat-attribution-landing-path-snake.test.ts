import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseJoin } from "../src/accounts.ts";

describe("plat-attribution-landing-path-snake", () => {
  test("plat-attribution-landing-path-snake", () => {
    expect(parseAttribution({ landing_path: "/join" })?.landingPath).toBe("/join");
  });
});
