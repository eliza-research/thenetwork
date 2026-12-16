import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-reopen-enable", () => {
  test("plat-domain-reopen-enable", () => {
    expect(parseDomainCommand("reopen dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
  });
});
