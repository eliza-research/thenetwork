import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-companions-friendship", () => {
  test("plat-domain-companions-friendship", () => {
    expect(parseDomainCommand("enable companions")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable companion")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
