import { describe, expect, it } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const nowMs = Date.parse("2026-12-14T15:00:00Z");
const originalAt = Date.parse("2026-12-18T00:00:00Z");
const at = (body: string) => {
  const command = parseNaturalReschedule(body, { nowMs, originalAt });
  return command?.kind === "request" ? command.proposedAt : undefined;
};

describe("explicit hour with a daypart in a reschedule", () => {
  it("honours the stated hour instead of the daypart default", () => {
    expect(at("move it to tomorrow at 8 in the morning")).toBe(Date.parse("2026-12-15T13:00:00Z"));
    expect(at("move it to tomorrow morning at 8")).toBe(Date.parse("2026-12-15T13:00:00Z"));
    expect(at("move it to Friday at 8 in the evening")).toBe(Date.parse("2026-12-19T01:00:00Z"));
    expect(at("move it to Friday evening at 8, not morning")).toBe(Date.parse("2026-12-19T01:00:00Z"));
    expect(at("move it to Friday morning at 8:30")).toBe(Date.parse("2026-12-18T13:30:00Z"));
    expect(at("move it to Friday evening at 8:30")).toBe(Date.parse("2026-12-19T01:30:00Z"));
  });

  it("keeps daypart-only and am/pm forms as they were", () => {
    expect(at("move it to tomorrow morning")).toBe(Date.parse("2026-12-15T15:00:00Z"));
    expect(at("move it to Friday evening")).toBe(Date.parse("2026-12-19T00:00:00Z"));
    expect(at("move it to tomorrow at 8am")).toBe(Date.parse("2026-12-15T13:00:00Z"));
  });
});
