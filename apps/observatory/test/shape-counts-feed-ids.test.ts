import { describe, expect, test } from "vitest";
import { shapeDelta } from "../src/shape.ts";
import type { ObsDelta } from "../src/types.ts";

describe("counts view feed", () => {
  test("does not carry the member or opportunity ids behind an anonymised line", () => {
    const delta = {
      version: 1,
      clock: {},
      feed: [{ seq: 1, t: 0, kind: "block", text: "Maya blocked Sam", members: ["mem_a", "mem_b"], opportunityId: "opp_1" }],
    } as unknown as ObsDelta;
    const shaped = shapeDelta(delta, "counts", false);
    expect(shaped.feed).toEqual([{ seq: 1, t: 0, kind: "block", text: "Block recorded (2 members)" }]);
    expect(shapeDelta(delta, "full", false).feed?.[0]?.members).toEqual(["mem_a", "mem_b"]);
  });
});
