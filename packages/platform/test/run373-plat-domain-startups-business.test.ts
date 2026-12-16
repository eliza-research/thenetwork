import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-startups-business", () => {
  test("plat-domain-startups-business", () => {
    expect(parseDomainCommand("enable startups")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable startup")).toEqual({ action: "enable", domains: ["business"] });
  });
});
