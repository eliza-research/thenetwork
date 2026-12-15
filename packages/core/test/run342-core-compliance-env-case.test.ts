import { describe, expect, test } from "vitest";
import { evaluateComplianceGate } from "../src/pacing/compliance.ts";

describe("core-compliance-env-case", () => {
  test("core-compliance-env-case", () => {
    { const d = evaluateComplianceGate({ mode: "us_b2b_commercial_email", env: " Production " as never, allowAmberInProd: false, hasHitlApproval: true }); expect(d.allowed).toBe(false); expect(d.code).toBe("amber_disabled_in_deployed_env"); }
    { const d = evaluateComplianceGate({ mode: "us_b2b_commercial_email", env: "dev", allowAmberInProd: false, hasHitlApproval: true }); expect(d.allowed).toBe(true); }
  });
});
