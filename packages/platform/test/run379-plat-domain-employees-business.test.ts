import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-employees-business", () => {
  test("plat-domain-employees-business", () => {
    expect(parseDomainCommand("enable employees")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable employee")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
