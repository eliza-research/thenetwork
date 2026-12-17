import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-mentors-business", () => {
  test("plat-domain-mentors-business", () => {
    expect(parseDomainCommand("enable mentors")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable mentor")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
