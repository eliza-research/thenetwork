import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-suspend-disable", () => {
  test("plat-domain-suspend-disable", () => {
    expect(parseDomainCommand("suspend dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
