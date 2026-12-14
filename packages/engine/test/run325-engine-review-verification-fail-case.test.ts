import { describe, expect, test } from "vitest";
import { reviewReason } from "../src/packs/dating/rules.ts";

describe("engine-review-verification-fail-case", () => {
  test("engine-review-verification-fail-case", () => {
    const opts = { verification: { required: false }, safetyGate: false, safetyCues: [], trust: { enabled: false } } as never; const prof = (verification: string[]) => ({ verification, safety: [], history: {} }) as never; expect(reviewReason(prof(["verify:age:FAIL"]), opts)).toBe("verification_failed"); expect(reviewReason(prof([" verify:liveness:fail "]), opts)).toBe("verification_failed");
    const req = { verification: { required: true }, safetyGate: false, safetyCues: [], trust: { enabled: false } } as never; expect(reviewReason(prof(["verify:age:pass", "verify:liveness:pass"]), req)).toBeNull();
  });
});
