import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("platform-domain-command-mixed", () => {
  test("platform-domain-command-mixed", () => {
    expect(parseDomainCommand("enable dating, disable business")).toBeNull();
    expect(parseDomainCommand("turn off dating, turn on business")).toBeNull();
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
  });
});
