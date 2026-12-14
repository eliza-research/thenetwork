import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("platform-domaincommand-negation", () => {
  test("platform-domaincommand-negation", () => {
    expect(parseDomainCommand("don't enable dating")).toBeNull();
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
