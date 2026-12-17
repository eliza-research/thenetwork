import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-recruiters-business", () => {
  test("plat-domain-recruiters-business", () => {
    expect(parseDomainCommand("enable recruiters")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable recruiter")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
