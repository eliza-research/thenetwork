import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("parseAttribution landingPath", () => {
  test("protocol-relative landing paths are invalid", () => {
    expect(parseAttribution({ landingPath: "//evil.example/path" })).toBe("invalid");
    expect(parseAttribution({ landingPath: "///evil.example" })).toBe("invalid");
  });

  test("ordinary same-site paths still parse", () => {
    expect(parseAttribution({ landingPath: "/join/nyc" })).toEqual({ landingPath: "/join/nyc" });
    expect(parseAttribution({ landingPath: "/" })).toEqual({ landingPath: "/" });
  });
});
