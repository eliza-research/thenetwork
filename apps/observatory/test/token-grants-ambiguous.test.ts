import { describe, expect, test } from "vitest";
import { parseTokenGrants } from "../src/staff.ts";

describe("parseTokenGrants ambiguous entries", () => {
  test("an entry that is a grant on both sides of the colon throws", () => {
    expect(() => parseTokenGrants("admin@*:analyst@*")).toThrow();
    expect(() => parseTokenGrants("analyst@ntwrk:admin@ntwrk")).toThrow();
  });

  test("grant-first and token-first entries still parse", () => {
    expect(parseTokenGrants("admin@*:long-random-token").get("long-random-token")).toEqual([{ role: "admin", app: "*" }]);
    expect(parseTokenGrants("long-random-token:analyst@ntwrk").get("long-random-token")).toEqual([{ role: "analyst", app: "ntwrk" }]);
    expect(parseTokenGrants("admin@*:abc:def123").get("abc:def123")).toEqual([{ role: "admin", app: "*" }]);
  });
});
