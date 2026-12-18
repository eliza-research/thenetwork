import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-retire-disable", () => {
  test("plat-domain-retire-disable", () => {
    expect(parseDomainCommand("retire dating")).toEqual({ action: "disable", domains: ["love"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["love"] });
  });
});
