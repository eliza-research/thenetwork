import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-count-me-in", () => {
  test("plat-domain-count-me-in", () => {
    expect(parseDomainCommand("count me in for dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("don't count me in for dating")).toBeNull();
    expect(parseDomainCommand("never count me in for dating")).toBeNull();
    expect(parseDomainCommand("count me out for dating")).toEqual({ action: "disable", domains: ["dating"] });
  });
});
