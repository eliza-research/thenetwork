import { describe, expect, test } from "vitest";
import { evaluateComplianceGate } from "../src/pacing/compliance.ts";

const gate = (recipientCountry: string) =>
  evaluateComplianceGate({
    mode: "us_b2b_commercial_email",
    env: "production",
    allowAmberInProd: true,
    hasHitlApproval: true,
    recipientCountry,
  });

describe("compliance opt-in country spellings", () => {
  test("dotted and locale-tag opt-in countries require recorded consent", () => {
    for (const country of ["D.E.", "U.K.", "de-DE", "en_GB", "fr-FR"]) {
      const decision = gate(country);
      expect(decision.allowed).toBe(false);
      expect(decision.code).toBe("opt_in_required_for_jurisdiction");
    }
    expect(gate("en-US").allowed).toBe(true);
  });
});
