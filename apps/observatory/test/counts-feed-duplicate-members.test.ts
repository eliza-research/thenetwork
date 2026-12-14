import { describe, expect, test } from "vitest";
import { shapeState } from "../src/shape.ts";

const state = (members: string[]) => ({
  members: [], opportunities: [],
  feed: [{ kind: "join", text: "x", members }],
}) as never;

describe("counts feed duplicate members", () => {
  test("the same member listed twice is one member", () => {
    expect(shapeState(state(["m1", "m1"]), "counts", false).feed[0]!.text)
      .toBe("a member joined the Network");
    expect(shapeState(state(["m1", "m1", "m2"]), "counts", false).feed[0]!.text)
      .toBe("a member joined the Network (2 members)");
  });

  test("distinct members keep their count", () => {
    expect(shapeState(state(["m1", "m2", "m3"]), "counts", false).feed[0]!.text)
      .toBe("a member joined the Network (3 members)");
    expect(shapeState(state([]), "counts", false).feed[0]!.text)
      .toBe("a member joined the Network");
  });
});
