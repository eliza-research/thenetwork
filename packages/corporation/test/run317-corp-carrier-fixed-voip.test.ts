import { describe, expect, test } from "vitest";
import { DefaultPhoneCarrierChecker } from "../src/missions.ts";

describe("corp-carrier-fixed-voip", () => {
  test("corp-carrier-fixed-voip", () => {
    expect(new DefaultPhoneCarrierChecker().checkLine(undefined, "fixed_voip").isVoip).toBe(true);
    expect(new DefaultPhoneCarrierChecker().checkLine(undefined, "mobile").isVoip).toBe(false);
  });
});
