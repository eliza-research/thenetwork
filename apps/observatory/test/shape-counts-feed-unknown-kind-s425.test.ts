import { describe, expect, test } from "vitest";
import { shapeDelta } from "../src/shape.ts";
describe("counts feed lines", () => {
  test("an unknown feed kind reads as generic activity, not undefined", () => {
    const out = shapeDelta({ feed: [{ kind: "mystery", text: "Maya said a private thing", members: ["a", "b"] }] } as never, "counts", false);
    expect(out.feed?.[0]?.text).toBe("Activity recorded (2 members)");
  });
  test("a known feed kind still reads as its counts line", () => {
    const out = shapeDelta({ feed: [{ kind: "join", text: "Maya joined" }] } as never, "counts", false);
    expect(out.feed?.[0]?.text).toBe("a member joined the Network");
  });
});
