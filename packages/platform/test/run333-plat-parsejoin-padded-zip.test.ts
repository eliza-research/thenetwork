import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts"; import { APPS } from "../src/apps.ts";

describe("plat-parsejoin-padded-zip", () => {
  test("plat-parsejoin-padded-zip", () => {
    const body = { firstName: "Sam", age: 30, consent: { sms: true, wording: APPS.friends.consent.text }, zip: " 10001 " }; expect(parseJoin(body)?.zip).toBe("10001");
    expect(parseJoin({ ...body, zip: "1000" })).toBeUndefined();
  });
});
