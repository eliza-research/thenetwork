import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const opts = { nowMs: Date.UTC(2026, 11, 13), openRef: "abcdefghijklmnop" };

describe("parseNaturalReschedule simple vote tails", () => {
  test("sounds great/perfect, absolutely, definitely and count me in accept like sounds good", () => {
    for (const s of ["sounds good", "sounds great", "sounds perfect", "absolutely", "definitely", "count me in", "i'm in"]) {
      expect(parseNaturalReschedule(s, opts)).toEqual({ kind: "vote", ref: opts.openRef, accepted: true });
    }
  });
  test("keep/leave it as is and no thanks decline like keep the original", () => {
    for (const s of ["keep the original", "keep it as is", "leave it as is", "no thanks"]) {
      expect(parseNaturalReschedule(s, opts)).toEqual({ kind: "vote", ref: opts.openRef, accepted: false });
    }
  });
  test("an unrelated reply is not a vote", () => {
    expect(parseNaturalReschedule("sounds expensive", opts)).toBeUndefined();
  });
});
