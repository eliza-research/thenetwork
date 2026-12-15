import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-join-age-string", () => {
  test("plat-join-age-string", () => {
    const join = parseJoin({ firstName: "Ana", age: "30", consent: { sms: true, version: "v1" } });
    expect(join?.age).toBe(30);
  });
});
