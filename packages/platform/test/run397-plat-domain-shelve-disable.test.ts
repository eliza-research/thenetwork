import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-shelve-disable", () => {
  test("plat-domain-shelve-disable", () => {
    expect(parseDomainCommand("shelve dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
