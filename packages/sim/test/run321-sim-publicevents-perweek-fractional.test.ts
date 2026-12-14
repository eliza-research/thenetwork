import { describe, expect, test } from "vitest";
import { publicEvents } from "../src/snapshot.ts";

describe("sim-publicevents-perweek-fractional", () => {
  test("sim-publicevents-perweek-fractional", () => {
    const snap = { now: 0, members: [{ id: "m1", homeCity: "nyc", age: 30 }], facets: [{ memberId: "m1", kind: "interest", tags: ["chess"] }] } as never;
    expect(publicEvents(snap, 2.5)).toHaveLength(4);
    expect(publicEvents(snap, 2)).toHaveLength(4);
    expect(publicEvents(snap, Number.NaN)).toHaveLength(0);
  });
});
