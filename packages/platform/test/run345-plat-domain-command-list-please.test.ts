import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-command-list-please", () => {
  test("plat-domain-command-list-please", () => {
    expect(parseDomainCommand("show my domains please")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("please list domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("domains")).toEqual({ action: "list", domains: [] });
  });
});
