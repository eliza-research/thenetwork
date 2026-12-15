import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-command-switch-on", () => {
  test("plat-domain-command-switch-on", () => {
    expect(parseDomainCommand("switch dating on")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("turn dating back on")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("turn on dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("switch dating off")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("turn dating back off")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("switch work on")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("switch work on Friday")).toBeNull();
  });
});
