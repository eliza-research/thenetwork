import { describe, expect, test } from "vitest";
import { DefaultPhoneCarrierChecker } from "../src/missions.ts";

describe("corp-carrier-softphone-voip", () => {
  test("corp-carrier-softphone-voip", () => {
    const checker = new DefaultPhoneCarrierChecker();
    expect(checker.checkLine(undefined, "softphone").isVoip).toBe(true);
    expect(checker.checkLine(undefined, "internet phone").isVoip).toBe(true);
    expect(checker.checkLine(undefined, "mobile").isVoip).toBe(false);
  });
});
