import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "report_received", at: 0, payload }) as never;
describe("report-received kind in event lines", () => {
  test("a malformed kind reads as unspecified", () => {
    expect(describeEvent(row({ memberId: "m1", target: "m2", kind: {} })).text).toBe("m1 reported m2: unspecified (by text, never met through us)");
    expect(describeEvent(row({ memberId: "m1", target: "m2", kind: ["spam"] })).text).toBe("m1 reported m2: unspecified (by text, never met through us)");
    expect(describeEvent(row({ memberId: "m1", target: "m2", kind: 7 })).text).toBe("m1 reported m2: unspecified (by text, never met through us)");
    expect(describeEvent(row({ memberId: "m1", target: "m2", kind: "  " })).text).toBe("m1 reported m2: unspecified (by text, never met through us)");
    expect(describeEvent(row({ memberId: "m1", target: "m2" })).text).toBe("m1 reported m2: unspecified (by text, never met through us)");
  });
  test("a well-formed kind still renders", () => {
    expect(describeEvent(row({ memberId: "m1", target: "m2", kind: "spam_message", source: "check_in", met: true })).text).toBe("m1 reported m2: spam message (at the check-in after a date, they met)");
  });
});
