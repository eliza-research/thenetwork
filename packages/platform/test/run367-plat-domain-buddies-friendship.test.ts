import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-buddies-friendship", () => {
  test("plat-domain-buddies-friendship", () => {
    expect(parseDomainCommand("enable buddies")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable friends")).toEqual({ action: "enable", domains: ["friendship"] });
  });
});
