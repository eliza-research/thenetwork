import { describe, expect, test } from "vitest";
import { hiddenFree } from "../src/agent/availability.ts";
import type { Persona } from "../src/persona.ts";

// A night owl: wakes at noon, sleeps at 04:00, free on Monday evenings.
const owl = {
  id: "night-owl",
  homeCity: "nyc",
  routine: { wake: 12, sleep: 4, busyBlocks: [], freeEvenings: [1] },
} as unknown as Persona;

const someSeedFree = (t: number) => {
  for (let seed = 1; seed <= 50; seed++) if (hiddenFree(owl, t, seed, "nyc")) return true;
  return false;
};

describe("hiddenFree after midnight", () => {
  test("01:00 on Tuesday is still Monday evening for a 04:00 bedtime", () => {
    // Tuesday 2026-12-22 01:00 in New York (EST, UTC-5).
    expect(someSeedFree(Date.UTC(2026, 11, 22, 6))).toBe(true);
  });

  test("the same small hour after a non-free evening, and a slot ending after bedtime, stay busy", () => {
    // Wednesday 01:00 follows Tuesday evening, which is not a free evening.
    expect(someSeedFree(Date.UTC(2026, 11, 23, 6))).toBe(false);
    // Tuesday 03:00 is a two-hour slot ending at 05:00, past the 04:00 bedtime.
    expect(someSeedFree(Date.UTC(2026, 11, 22, 8))).toBe(false);
  });

  test("ordinary daytime availability is unchanged", () => {
    // Monday 13:00 in New York: after waking + 1h, weekday daytime.
    expect(someSeedFree(Date.UTC(2026, 11, 21, 18))).toBe(true);
    // Monday 08:00 is before this persona wakes.
    expect(someSeedFree(Date.UTC(2026, 11, 21, 13))).toBe(false);
  });
});
