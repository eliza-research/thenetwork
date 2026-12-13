import { describe, expect, test } from "vitest";
import { appForHost, DEFAULT_HOST_MAP, DEV_HOST_MAP, DOMAIN_ALIAS_PATTERNS, PAGES_PROJECT, parseDomainCommand } from "../src/apps.ts";

describe("platform host routing tables", () => {
  test("host maps, pages projects and alias patterns cannot be mutated through their exports", () => {
    expect(Object.isFrozen(PAGES_PROJECT)).toBe(true);
    expect(Object.isFrozen(DEFAULT_HOST_MAP)).toBe(true);
    expect(Object.isFrozen(DEV_HOST_MAP)).toBe(true);
    expect(Object.isFrozen(DOMAIN_ALIAS_PATTERNS)).toBe(true);
    expect(Object.isFrozen(DOMAIN_ALIAS_PATTERNS[0])).toBe(true);
    expect(() => {
      (DEFAULT_HOST_MAP as Record<string, string>)["slop.date"] = "friends";
    }).toThrow();
    expect(appForHost("slop.date")).toBe("slop");
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
