import { describe, expect, it } from "vitest";
import { shapeState } from "../src/shape.ts";

const state = (members: string[]) => ({
  members: [], opportunities: [],
  feed: [{ t: 0, kind: "meeting", text: "Meeting set", members }],
}) as never;

describe("counts feed member count", () => {
  it("counts each member once however often the feed item names them", () => {
    const feed = shapeState(state(["m1", "m1", "m2"]), "counts" as never, false).feed;
    expect(feed[0]?.text).toBe("Meeting scheduled (2 members)");
  });
  it("keeps distinct members and a single member as they are", () => {
    expect(shapeState(state(["m1", "m2", "m3"]), "counts" as never, false).feed[0]?.text)
      .toBe("Meeting scheduled (3 members)");
    expect(shapeState(state(["m1", "m1"]), "counts" as never, false).feed[0]?.text)
      .toBe("Meeting scheduled");
  });
});
