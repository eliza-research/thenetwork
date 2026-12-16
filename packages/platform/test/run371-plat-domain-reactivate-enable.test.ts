import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-reactivate-enable", () => {
  test("plat-domain-reactivate-enable", () => {
    expect(parseDomainCommand("reactivate dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
  });
});
