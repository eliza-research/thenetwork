import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-playmates-friendship", () => {
  test("plat-domain-playmates-friendship", () => {
    expect(parseDomainCommand("enable playmates")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable playmate")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
