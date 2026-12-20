import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("report received events", () => {
  test("malformed reporter and target ids are not stated as objects", () => {
    const out = describeEvent({ type: "report_received", at: 0, payload: { memberId: {}, target: [], kind: "spam" } } as never);
    expect(out.text).toBe("A member reported another member: spam (by text, never met through us)");
  });
  test("well-formed ids still read as named", () => {
    const out = describeEvent({ type: "report_received", at: 0, payload: { memberId: "Ana", target: "Bo", kind: "spam" } } as never);
    expect(out.text).toBe("Ana reported Bo: spam (by text, never met through us)");
  });
});
