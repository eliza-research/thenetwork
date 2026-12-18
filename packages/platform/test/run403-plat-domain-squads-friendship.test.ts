import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-squads-friendship", () => {
  test("plat-domain-squads-friendship", () => {
    expect(parseDomainCommand("enable squads")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable squad")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["love"] });
  });
});
