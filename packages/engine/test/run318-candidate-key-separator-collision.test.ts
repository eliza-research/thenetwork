import { describe, expect, test } from "vitest";
import { makeCandidate } from "../src/genkit.ts";

describe("candidate-key-separator-collision", () => {
  test("candidate-key-separator-collision", () => {
    const base = { kind: "group", objective: "x", evidence: {}, fit: 1, benefit: {}, warm: 0, alternates: [], exploration: false, safetyClass: "low", timeSensitive: false, riskText: "", category: "social", roles: {}, format: "group", channels: new Set<string>() } as never;
    const a = makeCandidate({ ...(base as object), generator: "g", participants: ["a,b", "c"] } as never);
    const b = makeCandidate({ ...(base as object), generator: "g", participants: ["a", "b,c"] } as never);
    expect(a.key).not.toBe(b.key);
    const c = makeCandidate({ ...(base as object), generator: "g", participants: ["m1", "m2"] } as never);
    const d = makeCandidate({ ...(base as object), generator: "g", participants: ["m2", "m1"] } as never);
    expect(c.key).toBe(d.key);
  });
});
