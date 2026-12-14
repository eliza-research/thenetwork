import { describe, expect, test } from "vitest";
import { hasBusinessTagPrefix, isBusinessProxyTag, isBusinessTagExact, stripBusinessTag } from "../src/packs/business/schema.ts";

describe("business tag prefix casing", () => {
  test("capitalised prefixes strip, match and guard like the plain spelling", () => {
    expect(stripBusinessTag("Business:Skill:TypeScript", "skill")).toBe("TypeScript");
    expect(stripBusinessTag("PEON:SKILL:Rust", "skill")).toBe("Rust");
    expect(hasBusinessTagPrefix("BUSINESS:EXCLUDE:acme", "exclude")).toBe(true);
    expect(isBusinessTagExact("Business:Verified", "verified")).toBe(true);
    expect(isBusinessProxyTag("Business:Proxy:zip")).toBe(true);
  });

  test("values keep their casing and other tags stay unmatched", () => {
    expect(stripBusinessTag("business:skill:TypeScript", "skill")).toBe("TypeScript");
    expect(stripBusinessTag("business:skillx:rust", "skill")).toBeUndefined();
    expect(isBusinessTagExact("business:verified:yes", "verified")).toBe(false);
    expect(isBusinessProxyTag("business:skill:rust")).toBe(false);
  });
});
