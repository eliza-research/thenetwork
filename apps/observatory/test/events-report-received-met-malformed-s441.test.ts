import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "report_received", at: 0, payload }) as never;
const base = { memberId: "a", target: "b", kind: "spam", source: "text" };
describe("report-received met flag in event lines", () => {
  test("a malformed or missing met flag reads as unknown, not met or never met", () => {
    expect(describeEvent(row({ ...base, met: "false" })).text).toContain("whether they met is unknown");
    expect(describeEvent(row({ ...base, met: {} })).text).toContain("whether they met is unknown");
    expect(describeEvent(row({ ...base })).text).toContain("whether they met is unknown");
  });
  test("recorded met and never-met still render", () => {
    expect(describeEvent(row({ ...base, met: true })).text).toContain(", they met");
    expect(describeEvent(row({ ...base, met: false })).text).toContain(", never met through us");
  });
});
