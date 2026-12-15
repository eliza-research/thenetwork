import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-command-switch-off", () => {
  test("plat-domain-command-switch-off", () => {
    expect(parseDomainCommand("switch dating off")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("turn friends off please")).toEqual({ action: "disable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
