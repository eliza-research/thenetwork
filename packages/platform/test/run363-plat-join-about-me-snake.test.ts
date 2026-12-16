import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseJoin } from "../src/accounts.ts";

describe("plat-join-about-me-snake", () => {
  test("plat-join-about-me-snake", () => {
    const join = parseJoin({ firstName: "Ana", age: 30, about_me: "I like hiking", consent: { sms: true, version: "v1" } });
    expect(join?.about).toBe("I like hiking");
  });
});
