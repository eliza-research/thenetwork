import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-lovebirds-dating", () => {
  test("plat-domain-lovebirds-dating", () => {
    expect(parseDomainCommand("enable lovebirds")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable lovebird")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
