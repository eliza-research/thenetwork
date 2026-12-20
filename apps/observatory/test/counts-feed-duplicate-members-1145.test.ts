import { describe, expect, test } from "vitest";
import { shapeState } from "../src/shape.ts";
import type { ObsState } from "../src/types.ts";

describe("counts-view feed lines", () => {
  test("a member listed twice is one member in the count", () => {
    const state = {
      members: [], opportunities: [],
      feed: [
        { seq: 1, t: 0, kind: "join", text: "x", members: ["a", "a"] },
        { seq: 2, t: 0, kind: "join", text: "y", members: ["a", "b", "b"] },
      ],
    } as unknown as ObsState;
    const feed = shapeState(state, "counts", false).feed;
    expect(feed[0]!.text).toBe("a member joined the Network");
    expect(feed[1]!.text).toBe("a member joined the Network (2 members)");
  });
});
