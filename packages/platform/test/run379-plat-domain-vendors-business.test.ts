import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-vendors-business", () => {
  test("plat-domain-vendors-business", () => {
    expect(parseDomainCommand("enable vendors")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable vendor")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
