import { describe, expect, it } from "vitest";
import { shapeDelta } from "../src/shape.ts";
import type { ObsDelta } from "../src/types.ts";

const delta = (feed: ObsDelta["feed"]): ObsDelta => ({
  version: 1,
  clock: { now: 0, start: 0, day: 0, playing: false, speed: 1, waitingForPlayer: false },
  feed,
});

describe("counts feed member count", () => {
  it("a member listed twice is counted once", () => {
    const out = shapeDelta(delta([
      { seq: 1, t: 0, kind: "meeting", text: "hidden", members: ["m1", "m1", "m2"] },
      { seq: 2, t: 0, kind: "join", text: "hidden", members: ["m1", "m1"] },
    ]), "counts", false);
    expect(out.feed?.map(f => f.text)).toEqual(["Meeting scheduled (2 members)", "a member joined the Network"]);
  });
  it("distinct members still count as before", () => {
    const out = shapeDelta(delta([
      { seq: 1, t: 0, kind: "meeting", text: "hidden", members: ["m1", "m2", "m3"] },
    ]), "counts", false);
    expect(out.feed?.[0]?.text).toBe("Meeting scheduled (3 members)");
  });
});
