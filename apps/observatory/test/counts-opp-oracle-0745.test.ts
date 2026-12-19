import { describe, expect, test } from "vitest";
import { countsOpp } from "../src/shape.ts";

describe("countsOpp hidden truth", () => {
  test("an unsafe oracle kept for the full view does not reach the counts view", () => {
    const opp = {
      id: "opp_1", kind: "intro", source: "engine", generator: "g", city: "nyc",
      objective: "secret objective", score: 1, explanations: { mem_1: "why" },
      exploration: false, participants: ["mem_1"], alternates: [], state: "PROPOSED",
      status: {}, enjoyment: {}, createdAt: 0, updatedAt: 0,
      oracle: { unsafe: true, flags: ["minor_contact"] },
      feedback: [{ memberId: "mem_1", text: "private" }],
    };
    const shaped = countsOpp(opp as never);
    expect(shaped.oracle).toBeUndefined();
    expect(shaped.objective).toBe("");
    expect(shaped.explanations).toEqual({});
    expect(shaped.feedback).toBeUndefined();
  });
});
