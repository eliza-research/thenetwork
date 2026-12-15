import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-join-zip-number", () => {
  test("plat-join-zip-number", () => {
    const join = parseJoin({ firstName: "Ana", age: 30, zip: 60601, consent: { sms: true, version: "v1" } });
    expect(join?.zip).toBe("60601");
  });
});
