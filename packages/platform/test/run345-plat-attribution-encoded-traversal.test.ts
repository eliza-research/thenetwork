import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("plat-attribution-encoded-traversal", () => {
  test("plat-attribution-encoded-traversal", () => {
    expect(parseAttribution({ landingPath: "/%2e%2e/admin" })).toBe("invalid");
    expect(parseAttribution({ landingPath: "/%zz" })).toBe("invalid");
    expect(parseAttribution({ landingPath: "/join" })).toEqual({ landingPath: "/join" });
  });
});
