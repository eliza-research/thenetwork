import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-begin-enable", () => {
  test("plat-domain-begin-enable", () => {
    expect(parseDomainCommand("begin dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
  });
});
