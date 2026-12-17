import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-workmates-business", () => {
  test("plat-domain-workmates-business", () => {
    expect(parseDomainCommand("enable workmates")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable workmate")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
