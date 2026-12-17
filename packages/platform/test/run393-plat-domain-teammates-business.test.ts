import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-teammates-business", () => {
  test("plat-domain-teammates-business", () => {
    expect(parseDomainCommand("enable teammates")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable teammate")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
