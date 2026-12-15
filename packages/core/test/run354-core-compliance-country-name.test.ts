import { describe, expect, test } from "vitest";
import { evaluateComplianceGate } from "../src/pacing/compliance.ts";

describe("core-compliance-country-name", () => {
  test("core-compliance-country-name", () => {
    { const base = { mode: "us_b2b_commercial_email", hasHitlApproval: true } as const; expect(evaluateComplianceGate({ ...base, recipientCountry: "Germany" } as never).allowed).toBe(false); expect(evaluateComplianceGate({ ...base, recipientCountry: "DEU" } as never).allowed).toBe(false); expect(evaluateComplianceGate({ ...base, recipientCountry: "France" } as never).allowed).toBe(false); }
    { const base = { mode: "us_b2b_commercial_email", hasHitlApproval: true } as const; expect(evaluateComplianceGate({ ...base, recipientCountry: "DE" } as never).allowed).toBe(false); expect(evaluateComplianceGate({ ...base, recipientCountry: "US" } as never).allowed).toBe(true); expect(evaluateComplianceGate({ ...base, recipientCountry: "Germany", hasRecordedConsent: true } as never).allowed).toBe(true); }
  });
});
