import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-cronies-friendship", () => {
  test("plat-domain-cronies-friendship", () => {
    expect(parseDomainCommand("enable cronies")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable crony")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
