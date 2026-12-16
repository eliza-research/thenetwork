import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-coworkers-business", () => {
  test("plat-domain-coworkers-business", () => {
    expect(parseDomainCommand("enable coworkers")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable coworker")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable co-workers")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable co worker")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable co-worker")).toEqual({ action: "enable", domains: ["business"] });
  });
});
