import { describe, expect, test } from "vitest";
import { shapeDelta, shapeState } from "../src/shape.ts";
import type { ObsDelta, ObsState } from "../src/types.ts";

const requests = [{ id: "r1", memberId: "m1", kind: "people", category: "people", label: "a climbing partner", outcome: "waiting", tries: 1, openedAt: 0, ageHours: 1 }] as ObsState["requests"];

describe("counts view hides member requests", () => {
  test("shapeState drops requests for counts, keeps them for full", () => {
    const state = { members: [], opportunities: [], feed: [], requests } as unknown as ObsState;
    expect(shapeState(state, "counts", false).requests).toBeUndefined();
    expect(shapeState(state, "full", false).requests).toEqual(requests);
  });
  test("shapeDelta drops requests for counts, keeps them for full", () => {
    const delta = { version: 1, clock: {}, requests } as unknown as ObsDelta;
    expect(shapeDelta(delta, "counts", false).requests).toBeUndefined();
    expect(shapeDelta(delta, "full", false).requests).toEqual(requests);
  });
});
