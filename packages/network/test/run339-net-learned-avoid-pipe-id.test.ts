import { describe, expect, test } from "vitest";
import { learnedEdges } from "../src/store.ts";

describe("net-learned-avoid-pipe-id", () => {
  test("net-learned-avoid-pipe-id", () => {
    const state = { savedAt: 1000, opps: [], interactions: [], feedback: [], avoid: ["a|b|c"] } as never;
    const rows = learnedEdges(state);
    expect(rows.map(r => `${r.from_id}->${r.to_id}`).sort()).toEqual(["a->b|c", "b|c->a"]);
  });
});
