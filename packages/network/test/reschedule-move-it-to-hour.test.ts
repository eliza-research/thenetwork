import { describe, expect, it } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const nowMs = Date.parse("2026-12-14T15:00:00Z");
const originalAt = Date.parse("2026-12-17T23:00:00Z");
const at = (body: string) => {
  const command = parseNaturalReschedule(body, { nowMs, originalAt });
  return command?.kind === "request" ? command.proposedAt : undefined;
};

describe("bare hour after move it to", () => {
  it("reads move it to 7 like move it at 7 and move it to 7pm", () => {
    expect(at("move it to 7")).toBe(Date.parse("2026-12-18T00:00:00Z"));
    expect(at("move it at 7")).toBe(Date.parse("2026-12-18T00:00:00Z"));
    expect(at("move it to 7pm")).toBe(Date.parse("2026-12-18T00:00:00Z"));
    expect(at("move it to 7:30")).toBe(Date.parse("2026-12-18T00:30:00Z"));
  });

  it("keeps day-only and non-reschedule forms as they were", () => {
    expect(at("move it to Friday")).toBe(Date.parse("2026-12-18T23:00:00Z"));
    expect(at("can we do 7 instead")).toBeUndefined();
  });
});
