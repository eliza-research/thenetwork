import { describe, expect, test } from "vitest";
import { DefaultPhoneCarrierChecker } from "../src/missions.ts";

describe("corp-carrier-sip-pbx", () => {
  test("corp-carrier-sip-pbx", () => {
    const checker = new DefaultPhoneCarrierChecker();
    expect(checker.checkLine(undefined, "sip").isVoip).toBe(true);
    expect(checker.checkLine(undefined, "hosted pbx").isVoip).toBe(true);
    expect(checker.checkLine(undefined, "mobile").isVoip).toBe(false);
  });
});
