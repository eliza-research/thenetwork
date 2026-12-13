import { describe, expect, test } from "vitest";
import { findObfuscatedBrandDomains } from "../src/constants.ts";

describe("findObfuscatedBrandDomains hyphen dot", () => {
  test("hyphen and slash dot spellings are found", () => {
    expect(findObfuscatedBrandDomains("go to ntwrk-dot-party")).toContain("ntwrk.party");
    expect(findObfuscatedBrandDomains("go to ntwrk dot party")).toContain("ntwrk.party");
    expect(findObfuscatedBrandDomains("a party at the network")).toEqual([]);
  });
});
