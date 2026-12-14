import { describe, expect, it } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const nowMs = Date.parse("2026-12-14T15:00:00Z");
const originalAt = Date.parse("2026-12-18T00:00:00Z");
const at = (body: string) => {
  const cmd = parseNaturalReschedule(body, { nowMs, originalAt });
  return cmd?.kind === "request" ? cmd.proposedAt : undefined;
};

describe("refused reschedule daypart", () => {
  it("does not propose the refused daypart time", () => {
    expect(at("move it to Friday evening, not morning")).toBe(Date.parse("2026-12-19T00:00:00Z"));
    expect(at("move it to Friday morning, not evening")).toBe(Date.parse("2026-12-18T15:00:00Z"));
    expect(at("move it to Friday afternoon, not evening")).toBe(Date.parse("2026-12-18T20:00:00Z"));
    expect(at("move it to Friday evening, not in the morning")).toBe(Date.parse("2026-12-19T00:00:00Z"));
    expect(at("move it to Friday morning, not the evening")).toBe(Date.parse("2026-12-18T15:00:00Z"));
  });

  it("keeps stated dayparts as they were", () => {
    expect(at("move it to Friday evening")).toBe(Date.parse("2026-12-19T00:00:00Z"));
    expect(at("move it to Friday at 7")).toBe(Date.parse("2026-12-19T00:00:00Z"));
  });
});
