import { describe, expect, test } from "vitest";
import { assignRichness } from "../src/sources.ts";

describe("sim-richness-negative-mix", () => {
  test("sim-richness-negative-mix", () => {
    const cands = [{ id: "a", archetype: "regular", tenureDays: 10 }, { id: "b", archetype: "regular", tenureDays: 10 }] as never;
    const rng = { fork: () => ({ normal: () => 0 }) } as never;
    expect(assignRichness(cands, rng, { minimal: -1 }).size).toBe(2);
  });
});
