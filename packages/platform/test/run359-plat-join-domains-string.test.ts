import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-join-domains-string", () => {
  test("plat-join-domains-string", () => {
    const join = parseJoin({ firstName: "Ana", age: 30, domains: "dating", consent: { sms: true, version: "v1" } });
    expect(join?.domains).toEqual(["dating"]);
  });
});
