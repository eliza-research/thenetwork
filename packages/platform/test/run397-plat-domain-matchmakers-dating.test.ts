import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-matchmakers-dating", () => {
  test("plat-domain-matchmakers-dating", () => {
    expect(parseDomainCommand("enable matchmakers")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable matchmaker")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
