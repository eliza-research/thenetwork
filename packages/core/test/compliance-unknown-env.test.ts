import { describe, expect, test } from "vitest";
import { evaluateComplianceGate } from "../src/pacing/index.ts";

describe("evaluateComplianceGate runtime environment", () => {
  test("an unrecognised environment spelling does not bypass the AMBER deployed-env block", () => {
    for (const env of ["prod", "Production", "live"]) {
      const decision = evaluateComplianceGate({
        mode: "us_b2b_commercial_email",
        env: env as never,
        hasHitlApproval: true,
        allowAmberInProd: false,
        recipientCountry: "US",
      });
      expect(decision.allowed).toBe(false);
      expect(decision.code).toBe("unknown_environment_blocked");
    }
  });

  test("recognised environments keep their existing decisions", () => {
    expect(
      evaluateComplianceGate({
        mode: "us_b2b_commercial_email",
        env: "production",
        hasHitlApproval: true,
        allowAmberInProd: false,
        recipientCountry: "US",
      }).code,
    ).toBe("amber_disabled_in_deployed_env");
    expect(
      evaluateComplianceGate({
        mode: "us_b2b_commercial_email",
        env: "staging",
        hasHitlApproval: true,
        recipientCountry: "US",
      }).allowed,
    ).toBe(true);
  });
});
