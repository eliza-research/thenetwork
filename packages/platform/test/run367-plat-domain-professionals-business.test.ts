import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-professionals-business", () => {
  test("plat-domain-professionals-business", () => {
    expect(parseDomainCommand("enable professionals")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable work")).toEqual({ action: "enable", domains: ["business"] });
  });
});
