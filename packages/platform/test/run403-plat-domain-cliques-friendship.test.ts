import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-cliques-friendship", () => {
  test("plat-domain-cliques-friendship", () => {
    expect(parseDomainCommand("enable cliques")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable clique")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["love"] });
  });
});
