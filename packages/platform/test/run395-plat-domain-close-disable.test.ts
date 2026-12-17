import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-close-disable", () => {
  test("plat-domain-close-disable", () => {
    expect(parseDomainCommand("close dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("close friends")).toBeNull();
    expect(parseDomainCommand("add close friends")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("match me with close friends")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("open up to close friends")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("close my dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("close business")).toEqual({ action: "disable", domains: ["business"] });
  });
});
