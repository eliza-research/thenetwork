import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-soulmates-dating", () => {
  test("plat-domain-soulmates-dating", () => {
    expect(parseDomainCommand("enable soulmates")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable soulmate")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
