import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-negated-enable", () => {
  test("plat-domain-negated-enable", () => {
    expect(parseDomainCommand("do not enable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("never turn on dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
