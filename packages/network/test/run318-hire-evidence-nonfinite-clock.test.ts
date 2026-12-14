import { describe, expect, test } from "vitest";
import { readHireEvidence } from "../src/peon-hire-dispatch.ts";

describe("hire-evidence-nonfinite-clock", () => {
  test("hire-evidence-nonfinite-clock", () => {
    const records = { intents: [], facets: [] } as never;
    const seat = { id: "gig:post1", manager: "mgr" } as never;
    expect(readHireEvidence(records, seat, "cand", Number.NaN, false).verified).toBe(false);
    expect(readHireEvidence(records, seat, "cand", 1_000_000, false).verified).toBe(true);
  });
});
