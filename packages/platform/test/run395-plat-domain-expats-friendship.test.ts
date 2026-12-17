import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-expats-friendship", () => {
  test("plat-domain-expats-friendship", () => {
    expect(parseDomainCommand("enable expats")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable expat")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
