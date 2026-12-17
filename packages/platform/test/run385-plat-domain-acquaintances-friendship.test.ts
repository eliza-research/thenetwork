import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-acquaintances-friendship", () => {
  test("plat-domain-acquaintances-friendship", () => {
    expect(parseDomainCommand("enable acquaintances")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable acquaintance")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
