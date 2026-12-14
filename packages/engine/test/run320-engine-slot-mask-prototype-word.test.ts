import { describe, expect, test } from "vitest";
import { slotOverlapScore } from "../src/scoring.ts";

describe("engine-slot-mask-prototype-word", () => {
  test("engine-slot-mask-prototype-word", () => {
    const facet = (memberId: string) => ({ memberId, kind: "availability_pattern", scope: "shareable", tags: ["constructor"], value: "" });
    const w = { pack: { id: "ntwrk" }, now: 0, canonical: (id: string) => id, input: { facets: [facet("a"), facet("b")] } };
    expect(slotOverlapScore(w as never, ["a", "b"] as never)).toBeUndefined();
  });
});
