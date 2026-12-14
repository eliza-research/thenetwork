import { describe, expect, test } from "vitest";
import { DefaultPhoneCarrierChecker } from "../src/missions.ts";

describe("corp-carrier-explicit-not-voip", () => {
  test("corp-carrier-explicit-not-voip", () => {
    const checker = new DefaultPhoneCarrierChecker(); expect(checker.checkLine(undefined, "voip", false).isVoip).toBe(false); expect(checker.checkLine(undefined, "google_voice", false).isVoip).toBe(false);
    expect(checker.checkLine(undefined, "voip").isVoip).toBe(true); expect(checker.checkLine(undefined, "mobile", true).isVoip).toBe(true);
  });
});
