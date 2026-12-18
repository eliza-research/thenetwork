import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-flatmates-friendship", () => {
  test("plat-domain-flatmates-friendship", () => {
    expect(parseDomainCommand("enable flatmates")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable flatmate")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["love"] });
  });
});
