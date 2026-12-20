import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "safety_action", at: 0, payload }) as never;
describe("safety-action fields in event lines", () => {
  test("malformed action reads as unspecified, malformed actor/case are not stated", () => {
    expect(describeEvent(row({ action: {}, actor: {}, caseId: {} })).text).toBe("Staff unspecified");
    expect(describeEvent(row({ action: ["block"], actor: ["staff"], caseId: 7 })).text).toBe("Staff unspecified");
    expect(describeEvent(row({ action: "  ", actor: "  ", caseId: "  " })).text).toBe("Staff unspecified");
    expect(describeEvent(row({})).text).toBe("Staff unspecified");
  });
  test("well-formed fields still render", () => {
    expect(describeEvent(row({ action: "account_blocked", actor: "staff-1", caseId: "case-1" })).text)
      .toBe("Staff account blocked by staff-1 (case case-1)");
  });
});
