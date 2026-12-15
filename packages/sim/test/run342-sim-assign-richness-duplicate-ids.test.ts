import { describe, expect, test } from "vitest";
import { assignRichness } from "../src/sources.ts";

describe("sim-assign-richness-duplicate-ids", () => {
  test("sim-assign-richness-duplicate-ids", () => {
    { const r = { fork: () => ({ normal: () => 0 }) } as never; const cand = { id: "a", archetype: "regular", tenureDays: 10 } as never; const out = assignRichness([cand, cand, { id: "b", archetype: "regular", tenureDays: 10 } as never], r); expect(out.size).toBe(2); }
    { const r = { fork: () => ({ normal: () => 0 }) } as never; expect(assignRichness([{ id: "a", archetype: "regular", tenureDays: 10 } as never], r).size).toBe(1); }
  });
});
