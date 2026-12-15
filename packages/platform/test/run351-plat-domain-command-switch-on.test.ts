import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-command-switch-on", () => {
  test("plat-domain-command-switch-on", () => {
    expect(parseDomainCommand("switch dating on")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("turn dating back on")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("turn on dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
