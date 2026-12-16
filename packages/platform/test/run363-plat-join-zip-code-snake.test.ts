import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseJoin } from "../src/accounts.ts";

describe("plat-join-zip-code-snake", () => {
  test("plat-join-zip-code-snake", () => {
    const join = parseJoin({ firstName: "Ana", age: 30, zip_code: "60601", consent: { sms: true, version: "v1" } });
    expect(join?.zip).toBe("60601");
  });
});
