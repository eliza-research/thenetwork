import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-confidants-friendship", () => {
  test("plat-domain-confidants-friendship", () => {
    expect(parseDomainCommand("enable confidants")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable confidant")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
