import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-clients-business", () => {
  test("plat-domain-clients-business", () => {
    expect(parseDomainCommand("enable clients")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable client")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
