import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-join-consent-sms-string", () => {
  test("plat-join-consent-sms-string", () => {
    const join = parseJoin({ firstName: "Ana", age: 30, consent: { sms: "true", version: "v1" } });
    expect(join?.firstName).toBe("Ana");
  });
});
