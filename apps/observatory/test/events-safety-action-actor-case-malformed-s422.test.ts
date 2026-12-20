import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "safety_action", at: 0, payload }) as never;
describe("safety-action actor and case in event lines", () => {
  test("a malformed actor or case id is not stated", () => {
    expect(describeEvent(row({ action: "blocked", actor: {}, caseId: {} })).text).toBe("Staff blocked");
    expect(describeEvent(row({ action: "blocked", actor: ["staff"], caseId: 7 })).text).toBe("Staff blocked");
    expect(describeEvent(row({ action: "blocked", actor: "  ", caseId: " " })).text).toBe("Staff blocked");
    expect(describeEvent(row({ action: "blocked" })).text).toBe("Staff blocked");
  });
  test("well-formed actor and case id still render", () => {
    expect(describeEvent(row({ action: "blocked", actor: "staff-1", caseId: "case-9" })).text).toBe("Staff blocked by staff-1 (case case-9)");
  });
});
