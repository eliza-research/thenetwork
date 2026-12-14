import { describe, expect, test } from "vitest";
import { publicEvents } from "../src/snapshot.ts";

describe("sim-publicevents-winter-evening", () => {
  test("sim-publicevents-winter-evening", () => {
    const snap = { now: Date.UTC(2026, 0, 5), members: [{ id: "m1", homeCity: "nyc", age: 30 }], facets: [{ memberId: "m1", kind: "interest", tags: ["chess"] }] } as never;
    const events = publicEvents(snap, 6);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => new Date(e.start).getUTCHours() === 0)).toBe(true);
  });
});
