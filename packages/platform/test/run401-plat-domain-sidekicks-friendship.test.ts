import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-sidekicks-friendship", () => {
  test("plat-domain-sidekicks-friendship", () => {
    expect(parseDomainCommand("enable sidekicks")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable sidekick")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
