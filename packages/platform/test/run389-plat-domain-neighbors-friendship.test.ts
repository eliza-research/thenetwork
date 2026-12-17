import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-neighbors-friendship", () => {
  test("plat-domain-neighbors-friendship", () => {
    expect(parseDomainCommand("enable neighbors")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable neighbor")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
