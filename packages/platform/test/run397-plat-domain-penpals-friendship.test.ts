import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-penpals-friendship", () => {
  test("plat-domain-penpals-friendship", () => {
    expect(parseDomainCommand("enable penpals")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable penpal")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
