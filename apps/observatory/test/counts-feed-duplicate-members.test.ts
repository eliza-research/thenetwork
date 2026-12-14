import { describe, expect, test } from "vitest";
import { shapeState } from "../src/shape.ts";

const stateWith = (members: string[]) => ({
  members: [], opportunities: [], feed: [{ seq: 1, t: 0, kind: "join", text: "x", members }],
}) as never;

describe("counts feed member count", () => {
  test("a repeated member id counts once", () => {
    expect(shapeState(stateWith(["m1", "m1"]), "counts", false).feed[0]?.text).toBe("a member joined the Network");
    expect(shapeState(stateWith(["m1", "m2", "m1"]), "counts", false).feed[0]?.text).toBe("a member joined the Network (2 members)");
  });

  test("distinct members and no members keep their lines", () => {
    expect(shapeState(stateWith(["m1", "m2", "m3"]), "counts", false).feed[0]?.text).toBe("a member joined the Network (3 members)");
    expect(shapeState(stateWith([]), "counts", false).feed[0]?.text).toBe("a member joined the Network");
  });
});
