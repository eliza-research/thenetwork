import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-besties-friendship", () => {
  test("plat-domain-besties-friendship", () => {
    expect(parseDomainCommand("enable besties")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable bestie")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
