import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-executives-business", () => {
  test("plat-domain-executives-business", () => {
    expect(parseDomainCommand("enable executives")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable executive")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
