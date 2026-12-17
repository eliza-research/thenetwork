import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-honeys-dating", () => {
  test("plat-domain-honeys-dating", () => {
    expect(parseDomainCommand("enable honeys")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable honey")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
