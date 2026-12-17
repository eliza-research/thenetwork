import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-schoolmates-friendship", () => {
  test("plat-domain-schoolmates-friendship", () => {
    expect(parseDomainCommand("enable schoolmates")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable schoolmate")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
