import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-bachelors-dating", () => {
  test("plat-domain-bachelors-dating", () => {
    expect(parseDomainCommand("enable bachelors")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable bachelor")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
