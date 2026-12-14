import { describe, expect, test } from "vitest";
import { complianceTierOf, evaluateComplianceGate } from "../src/pacing/compliance.ts";

describe("compliance mode prototype names", () => {
  test("inherited Object names are unknown modes and fail closed", () => {
    for (const mode of ["toString", "constructor", "hasOwnProperty", "valueOf", "__proto__"]) {
      const decision = evaluateComplianceGate({ mode: mode as never, env: "production" });
      expect(decision.allowed).toBe(false);
      expect(decision.tier).toBe("RED");
      expect(decision.code).toBe("unknown_mode_blocked");
      expect(complianceTierOf(mode as never)).toBe("RED");
    }
  });

  test("recognised modes keep their tiers", () => {
    expect(complianceTierOf("official_api_opt_in")).toBe("GREEN");
    expect(complianceTierOf("us_b2b_commercial_email")).toBe("AMBER");
    expect(complianceTierOf("cold_sms_without_pewc")).toBe("RED");
    expect(evaluateComplianceGate({ mode: "public_open_data", env: "production" }).allowed).toBe(true);
  });
});
