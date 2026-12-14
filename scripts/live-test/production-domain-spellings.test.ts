import { describe, expect, test } from "vitest";
import { isProductionDomainUrl } from "./safety.ts";

describe("production domain spellings", () => {
  test("a scheme-less production host is still production", () => {
    expect(isProductionDomainUrl("//ntwrk.party/run")).toBe(true);
    expect(isProductionDomainUrl("user:pass@ntwrk.party/run")).toBe(true);
    expect(isProductionDomainUrl("ntwrk.party:443/run")).toBe(true);
    expect(isProductionDomainUrl("https://ntwrk.party/run")).toBe(true);
  });
  test("a staging host is not production", () => {
    expect(isProductionDomainUrl("//staging.example.com/run")).toBe(false);
    expect(isProductionDomainUrl("https://ntwrk.party.example.com/run")).toBe(false);
    expect(isProductionDomainUrl("https://example.com@staging.example.com/run")).toBe(false);
  });
});
