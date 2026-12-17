import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-freelancers-business", () => {
  test("plat-domain-freelancers-business", () => {
    expect(parseDomainCommand("enable freelancers")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable freelancer")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
