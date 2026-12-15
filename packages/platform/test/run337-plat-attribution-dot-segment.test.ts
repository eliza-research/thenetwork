import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("plat-attribution-dot-segment", () => {
  test("plat-attribution-dot-segment", () => {
    expect(parseAttribution({ landingPath: "/./admin" })).toBe("invalid");
    expect(parseAttribution({ landingPath: "/foo/./bar" })).toBe("invalid");
    expect(parseAttribution({ landingPath: "/foo/bar" })).toEqual({ landingPath: "/foo/bar" });
  });
});
