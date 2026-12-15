import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-join-home-city-snake", () => {
  test("plat-join-home-city-snake", () => {
    const join = parseJoin({ firstName: "Ana", age: 30, home_city: "Chicago", consent: { sms: true, version: "v1" } });
    expect(join?.homeCity).toBe("chicago");
  });
});
