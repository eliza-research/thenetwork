import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseJoin } from "../src/accounts.ts";

describe("plat-join-neighbourhood", () => {
  test("plat-join-neighbourhood", () => {
    const join = parseJoin({ firstName: "Ana", age: 30, neighbourhood: "Logan Square", consent: { sms: true, version: "v1" } });
    expect(join?.neighborhood).toBe("Logan Square");
  });
});
