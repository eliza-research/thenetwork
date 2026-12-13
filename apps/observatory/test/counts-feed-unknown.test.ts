import { describe, expect, test } from "vitest";
import { shapeState } from "../src/shape.ts";

describe("counts feed unknown kind", () => {
  test("unknown kind reads as generic activity", () => {
    const state = { members: [], opportunities: [], feed: [{ kind: "mystery", text: "secret detail", members: ["a", "b"] }] } as never;
    const out = shapeState(state, "counts", false) as unknown as { feed: { text: string }[] };
    expect(out.feed[0]!.text).toBe("Activity recorded (2 members)");
    expect(out.feed[0]!.text).not.toContain("secret");
  });
});
