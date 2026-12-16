import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-unpause-enable", () => {
  test("plat-domain-unpause-enable", () => {
    expect(parseDomainCommand("unpause dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("pause dating")).toEqual({ action: "disable", domains: ["dating"] });
  });
});
