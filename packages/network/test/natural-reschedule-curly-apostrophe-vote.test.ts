import { describe, expect, it } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const opts = { nowMs: Date.UTC(2026, 11, 27, 12, 0), openRef: "offer-1" };

describe("parseNaturalReschedule curly apostrophe vote replies", () => {
  it("reads a curly-apostrophe yes reply like the straight-apostrophe form", () => {
    expect(parseNaturalReschedule("I’m in", opts)).toEqual({ kind: "vote", ref: "offer-1", accepted: true });
  });

  it("reads curly-apostrophe no replies like the straight-apostrophe forms", () => {
    expect(parseNaturalReschedule("can’t make it", opts)).toEqual({ kind: "vote", ref: "offer-1", accepted: false });
    expect(parseNaturalReschedule("that doesn’t work", opts)).toEqual({ kind: "vote", ref: "offer-1", accepted: false });
  });

  it("still reads the straight-apostrophe forms", () => {
    expect(parseNaturalReschedule("I'm in", opts)).toEqual({ kind: "vote", ref: "offer-1", accepted: true });
    expect(parseNaturalReschedule("can't make it", opts)).toEqual({ kind: "vote", ref: "offer-1", accepted: false });
  });
});
