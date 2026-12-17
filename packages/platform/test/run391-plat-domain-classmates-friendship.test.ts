import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-classmates-friendship", () => {
  test("plat-domain-classmates-friendship", () => {
    expect(parseDomainCommand("enable classmates")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable classmate")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
