import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-neighbours-friendship", () => {
  test("plat-domain-neighbours-friendship", () => {
    expect(parseDomainCommand("enable neighbours")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable neighbour")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
