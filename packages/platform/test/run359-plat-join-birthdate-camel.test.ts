import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-join-birthdate-camel", () => {
  test("plat-join-birthdate-camel", () => {
    const join = parseJoin({ firstName: "Ana", birthDate: "1990-05-01", consent: { sms: true, version: "v1" } });
    expect(join?.birthDate).toBe(19900501);
  });
});
