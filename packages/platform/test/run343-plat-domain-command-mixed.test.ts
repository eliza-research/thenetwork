import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-command-mixed", () => {
  test("plat-domain-command-mixed", () => {
    expect(parseDomainCommand("enable dating and disable business")).toBeNull();
    expect(parseDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
