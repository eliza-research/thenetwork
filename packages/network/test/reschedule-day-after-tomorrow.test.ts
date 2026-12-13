import { describe, expect, it } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("parseNaturalReschedule day after tomorrow", () => {
  const nowMs = Date.UTC(2026, 9, 5, 16);
  const originalAt = Date.UTC(2026, 9, 8, 23);
  it("proposes two days out, not tomorrow", () => {
    expect(parseNaturalReschedule("move it to day after tomorrow at 7pm", { nowMs, originalAt }))
      .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 7, 23) });
  });
  it("controls: tomorrow still proposes one day out", () => {
    expect(parseNaturalReschedule("move it to tomorrow at 7pm", { nowMs, originalAt }))
      .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 6, 23) });
  });
});
