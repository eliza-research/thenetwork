import { describe, expect, test } from "vitest";
import { shapeState } from "../src/shape.ts";
import type { ObsState } from "../src/types.ts";

describe("counts-view engine feed line", () => {
  test("more proposals than candidates is not stated as a count", () => {
    const state = {
      members: [], opportunities: [],
      feed: [
        { seq: 1, t: 0, kind: "engine", text: "engine-v1 \u00B7 X: 9 proposals from 3 candidates" },
        { seq: 2, t: 0, kind: "engine", text: "engine-v1 \u00B7 X: 2 proposals from 3 candidates" },
      ],
    } as unknown as ObsState;
    const feed = shapeState(state, "counts", false).feed;
    expect(feed[0]!.text).toBe("Engine run");
    expect(feed[1]!.text).toBe("Engine proposed 2 of 3 candidates");
  });
});
