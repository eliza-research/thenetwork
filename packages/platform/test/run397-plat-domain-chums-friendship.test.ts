import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-chums-friendship", () => {
  test("plat-domain-chums-friendship", () => {
    expect(parseDomainCommand("enable chums")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable chum")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
