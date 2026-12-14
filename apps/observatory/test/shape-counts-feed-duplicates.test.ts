import { describe, expect, it } from "vitest";
import { shapeState } from "../src/shape.ts";

const state = (members: string[]) => ({
  members: [], opportunities: [],
  feed: [{ kind: "join", text: "x", members }],
}) as never;
describe("counts feed member count", () => {
  it("counts distinct members", () => {
    const out = shapeState(state(["a", "b"]), "counts", false) as never as { feed: { text: string }[] };
    expect(out.feed[0]!.text).toBe("a member joined the Network (2 members)");
  });
  it("does not count the same member twice", () => {
    const out = shapeState(state(["a", "a"]), "counts", false) as never as { feed: { text: string }[] };
    expect(out.feed[0]!.text).toBe("a member joined the Network");
  });
});
