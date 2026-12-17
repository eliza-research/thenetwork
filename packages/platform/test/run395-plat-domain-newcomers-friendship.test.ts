import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-newcomers-friendship", () => {
  test("plat-domain-newcomers-friendship", () => {
    expect(parseDomainCommand("enable newcomers")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable newcomer")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
