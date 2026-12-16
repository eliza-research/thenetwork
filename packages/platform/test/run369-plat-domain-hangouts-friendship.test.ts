import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-hangouts-friendship", () => {
  test("plat-domain-hangouts-friendship", () => {
    expect(parseDomainCommand("enable hangouts")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable friends")).toEqual({ action: "enable", domains: ["friendship"] });
  });
});
