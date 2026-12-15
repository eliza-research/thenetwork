import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-list-please", () => {
  test("plat-domain-list-please", () => {
    expect(parseDomainCommand("show my domains please")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("please list my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("show my domains")).toEqual({ action: "list", domains: [] });
  });
});
