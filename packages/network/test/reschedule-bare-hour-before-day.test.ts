import { describe, expect, it } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

// Mon 2026-12-21 12:00 America/New_York; original booking Fri 2026-12-25 19:00 NY.
const nowMs = Date.parse("2026-12-21T17:00:00Z");
const originalAt = Date.parse("2026-12-26T00:00:00Z");
const proposed = (body: string) => {
  const r = parseNaturalReschedule(body, { nowMs, originalAt });
  return r?.kind === "request" ? new Date(r.proposedAt).toISOString() : r;
};

describe("natural reschedule bare hour before the day", () => {
  it("reads the stated hour instead of keeping the original clock time", () => {
    // Saturday 2026-12-26 20:00 NY, not the original 19:00 carried over.
    expect(proposed("move it to 8 on saturday")).toBe("2026-12-27T01:00:00.000Z");
    expect(proposed("how about 8 on saturday")).toBe("2026-12-27T01:00:00.000Z");
    // Tuesday 2026-12-22 20:00 NY.
    expect(proposed("move it to 8 tomorrow")).toBe("2026-12-23T01:00:00.000Z");
  });

  it("keeps the forms that already worked", () => {
    expect(proposed("move it to 8pm on saturday")).toBe("2026-12-27T01:00:00.000Z");
    expect(proposed("move it to saturday at 8")).toBe("2026-12-27T01:00:00.000Z");
    expect(proposed("move it to saturday")).toBe("2026-12-27T00:00:00.000Z");
  });
});
