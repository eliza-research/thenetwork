import { describe, expect, test } from "vitest";
import { learnedEdges } from "../src/store.ts";

describe("net-learned-edges-invalid-date", () => {
  test("net-learned-edges-invalid-date", () => {
    const edges = learnedEdges({ opps: [], interactions: [], feedback: [{ from: "a", about: "b", sentiment: "positive", at: Number.NaN }], avoid: [], savedAt: Number.NaN } as never);
    expect(edges.length).toBe(1);
    expect(edges[0]?.created_at.getTime()).toBe(0);
    const dated = learnedEdges({ opps: [], interactions: [], feedback: [{ from: "a", about: "b", sentiment: "positive", at: 1000 }], avoid: [], savedAt: 2000 } as never);
    expect(dated[0]?.created_at.getTime()).toBe(1000);
  });
});
