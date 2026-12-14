import { describe, expect, test } from "vitest";
import { joinProfileText } from "../src/accounts.ts";

describe("plat-joinprofile-double-period", () => {
  test("plat-joinprofile-double-period", () => {
    expect(joinProfileText({ about: "Hi.", neighborhood: "Brooklyn.", zip: "10001" })).toBe("Hi.\nI live in Brooklyn.\nMy zip is 10001.");
    expect(joinProfileText({ about: "Hi.", neighborhood: "Brooklyn" })).toContain("I live in Brooklyn.");
  });
});
