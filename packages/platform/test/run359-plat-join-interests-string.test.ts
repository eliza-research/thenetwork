import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-join-interests-string", () => {
  test("plat-join-interests-string", () => {
    const join = parseJoin({ firstName: "Ana", age: 30, interests: "hiking, cooking", consent: { sms: true, version: "v1" } });
    expect(join?.interests).toEqual(["hiking", "cooking"]);
  });
});
