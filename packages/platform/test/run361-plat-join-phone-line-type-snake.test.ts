import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-join-phone-line-type-snake", () => {
  test("plat-join-phone-line-type-snake", () => {
    const join = parseJoin({ firstName: "Ana", age: 30, phone_line_type: "mobile", consent: { sms: true, version: "v1" } });
    expect(join?.phoneLineType).toBe("mobile");
  });
});
