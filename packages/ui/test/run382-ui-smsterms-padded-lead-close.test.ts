import { describe, expect, test } from "vitest";
import { smsTermsTextOf } from "../src/components/SmsTerms.tsx";

describe("ui-smsterms-padded-lead-close", () => {
  test("ui-smsterms-padded-lead-close", () => {
    expect(smsTermsTextOf("  By texting  ")).toBe("By texting"); expect(smsTermsTextOf("  at any time  ")).toBe("at any time");
    expect(smsTermsTextOf("   ")).toBeUndefined(); expect(smsTermsTextOf(undefined)).toBeUndefined(); expect(smsTermsTextOf("By texting")).toBe("By texting");
    expect(smsTermsTextOf(2026)).toBe(2026);
  });
});
