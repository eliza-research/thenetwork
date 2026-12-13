import { describe, expect, test } from "vitest";
import { evaluateComplianceGate } from "../src/pacing/compliance.ts";

describe("compliance recipientCountry spellings", () => {
  const gate = (recipientCountry: string, hasRecordedConsent = false) =>
    evaluateComplianceGate({
      mode: "us_b2b_commercial_email",
      env: "production",
      hasHitlApproval: true,
      allowAmberInProd: true,
      recipientCountry,
      hasRecordedConsent,
    });

  test("full names and alpha-3 codes for opt-in jurisdictions need consent", () => {
    for (const country of ["Germany", "DEU", "France", "fra", "United Kingdom", "Canada", "de"]) {
      const decision = gate(country);
      expect(decision.allowed).toBe(false);
      expect(decision.code).toBe("opt_in_required_for_jurisdiction");
    }
  });

  test("non-opt-in countries and consented sends still pass", () => {
    expect(gate("United States").allowed).toBe(true);
    expect(gate("US").allowed).toBe(true);
    expect(gate("Germany", true).allowed).toBe(true);
  });
});
