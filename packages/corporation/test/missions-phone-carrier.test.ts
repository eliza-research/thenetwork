import { describe, expect, it } from "vitest";
import { DefaultPhoneCarrierChecker } from "../src/missions.ts";

describe("DefaultPhoneCarrierChecker", () => {
  const checker = new DefaultPhoneCarrierChecker();
  it("a formatted mobile number is not VoIP", () => {
    expect(checker.checkLine("+1 (415) 555-0100", "mobile").isVoip).toBe(false);
    expect(checker.checkLine("415.555.0100", "mobile").isVoip).toBe(false);
    expect(checker.checkLine("+14155550100", "mobile").isVoip).toBe(false);
  });
  it("hyphenated and spaced VoIP line types are still VoIP", () => {
    expect(checker.checkLine("+14155550100", "non-fixed-voip").isVoip).toBe(true);
    expect(checker.checkLine("+14155550100", "Google Voice").isVoip).toBe(true);
    expect(checker.checkLine("+14155550100", "toll-free").isVoip).toBe(true);
  });
  it("garbage numbers still fail closed", () => {
    expect(checker.checkLine("call-me", "mobile").isVoip).toBe(true);
    expect(checker.checkLine("123", "mobile").isVoip).toBe(true);
  });
});
