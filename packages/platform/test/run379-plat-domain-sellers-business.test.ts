import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-sellers-business", () => {
  test("plat-domain-sellers-business", () => {
    expect(parseDomainCommand("enable sellers")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable seller")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
