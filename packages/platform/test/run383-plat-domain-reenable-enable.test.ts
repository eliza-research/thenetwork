import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-reenable-enable", () => {
  test("plat-domain-reenable-enable", () => {
    expect(parseDomainCommand("reenable dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
  });
});
