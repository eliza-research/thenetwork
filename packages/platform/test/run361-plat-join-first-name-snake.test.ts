import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-join-first-name-snake", () => {
  test("plat-join-first-name-snake", () => {
    const join = parseJoin({ first_name: "Ana", age: 30, consent: { sms: true, version: "v1" } });
    expect(join?.firstName).toBe("Ana");
  });
});
