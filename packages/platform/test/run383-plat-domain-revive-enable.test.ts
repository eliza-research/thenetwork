import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-revive-enable", () => {
  test("plat-domain-revive-enable", () => {
    expect(parseDomainCommand("revive dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
  });
});
