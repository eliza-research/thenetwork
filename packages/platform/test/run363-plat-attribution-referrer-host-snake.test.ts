import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseJoin } from "../src/accounts.ts";

describe("plat-attribution-referrer-host-snake", () => {
  test("plat-attribution-referrer-host-snake", () => {
    expect(parseAttribution({ referrer_host: "example.com" })?.referrerHost).toBe("example.com");
  });
});
