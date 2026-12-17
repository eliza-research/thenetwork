import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-homies-friendship", () => {
  test("plat-domain-homies-friendship", () => {
    expect(parseDomainCommand("enable homies")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable homie")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
