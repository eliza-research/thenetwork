import { describe, expect, it } from "vitest";
import { stateWithoutDeclined } from "../db/writer.ts";

describe("stateWithoutDeclined", () => {
  it("takes a declined-at-join member out of every per-member state list", () => {
    const state = {
      version: 3,
      members: [{ id: "adult", minor: false }, { id: "declined", minor: true, age: 12 }],
      trust: [{ id: "adult", level: "ok" }, { id: "declined", level: "hold" }],
      cases: [{ memberId: "declined", status: "open" }],
      deferred: [{ memberId: "declined" }, { memberId: "adult" }],
      requests: [{ memberId: "declined" }],
      counters: { probesSent: 2 },
    };
    const out = stateWithoutDeclined(state, new Set(["declined"]));
    expect(out.members).toEqual([{ id: "adult", minor: false }]);
    expect(out.trust).toEqual([{ id: "adult", level: "ok" }]);
    expect(out.cases).toEqual([]);
    expect(out.deferred).toEqual([{ memberId: "adult" }]);
    expect(out.requests).toEqual([]);
    expect(out.counters).toEqual({ probesSent: 2 });
    // The exported state itself is not mutated.
    expect(state.members).toHaveLength(2);
  });

  it("returns the state unchanged when nobody was declined", () => {
    const state = { members: [{ id: "adult" }] };
    expect(stateWithoutDeclined(state, new Set())).toBe(state);
  });

  it("does not invent lists the state does not carry", () => {
    const out = stateWithoutDeclined({ members: [{ id: "declined" }] }, new Set(["declined"]));
    expect(out).toEqual({ members: [] });
  });
});
