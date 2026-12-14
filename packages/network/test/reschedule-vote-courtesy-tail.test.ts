import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const opts = { nowMs: Date.UTC(2026, 11, 14), openRef: "abcdefghijklmnop" };

describe("parseNaturalReschedule vote courtesy tails", () => {
  test("a courtesy tail keeps an accept a vote", () => {
    for (const s of ["yes please", "yes, thanks", "yes thank you", "sounds good, thanks", "ok please!"]) {
      expect(parseNaturalReschedule(s, opts)).toEqual({ kind: "vote", ref: opts.openRef, accepted: true });
    }
  });
  test("a courtesy tail keeps a decline a vote", () => {
    for (const s of ["no, thanks", "no please", "no, thank you!", "keep it as is, please"]) {
      expect(parseNaturalReschedule(s, opts)).toEqual({ kind: "vote", ref: opts.openRef, accepted: false });
    }
  });
  test("controls: plain votes still read, and a qualified reply is still not a vote", () => {
    expect(parseNaturalReschedule("yes", opts)).toEqual({ kind: "vote", ref: opts.openRef, accepted: true });
    expect(parseNaturalReschedule("no thanks", opts)).toEqual({ kind: "vote", ref: opts.openRef, accepted: false });
    expect(parseNaturalReschedule("yes please, but not Friday", opts)).toBeUndefined();
    expect(parseNaturalReschedule("no please don't", opts)).toBeUndefined();
  });
});
