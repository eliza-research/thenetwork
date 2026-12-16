import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-roommates-friendship", () => {
  test("plat-domain-roommates-friendship", () => {
    expect(parseDomainCommand("enable roommates")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable roommate")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
