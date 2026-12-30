import { describe, expect, it } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const nowMs = Date.parse("2026-12-14T15:00:00Z");
const originalAt = Date.parse("2026-12-18T00:00:00Z");
const at = (body: string) => {
  const command = parseNaturalReschedule(body, { nowMs, originalAt });
  return command?.kind === "request" ? command.proposedAt : undefined;
};

describe("a stated hour with a noon daypart in a reschedule", () => {
  it("honours the stated hour instead of falling back to noon", () => {
    expect(at("move it to tomorrow lunch at 1")).toBe(Date.parse("2026-12-15T18:00:00Z"));
    expect(at("move it to tomorrow lunch at 2:30")).toBe(Date.parse("2026-12-15T19:30:00Z"));
    expect(at("move it to tomorrow lunch at 11")).toBe(Date.parse("2026-12-15T16:00:00Z"));
  });

  it("keeps the noon forms as they were", () => {
    expect(at("move it to tomorrow lunch")).toBe(Date.parse("2026-12-15T17:00:00Z"));
    expect(at("move it to tomorrow noon at 12:30")).toBe(Date.parse("2026-12-15T17:30:00Z"));
  });
});
