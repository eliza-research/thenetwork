import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("capital-reversed-penalty-still-locks", () => {
  test("capital-reversed-penalty-still-locks", () => {
    const abuse = { id: "a1", member: "m", category: "abuse", t: 1000, provenance: {} }; const clawback = { id: "c1", member: "m", category: "clawback", t: 2000, provenance: { reverses: "a1" } }; expect(vouchCapacity([abuse, clawback] as never, 3000)).toBeGreaterThan(0);
    expect(vouchCapacity([abuse] as never, 3000)).toBe(0);
  });
});
