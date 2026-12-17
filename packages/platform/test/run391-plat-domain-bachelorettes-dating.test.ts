import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-bachelorettes-dating", () => {
  test("plat-domain-bachelorettes-dating", () => {
    expect(parseDomainCommand("enable bachelorettes")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable bachelorette")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
