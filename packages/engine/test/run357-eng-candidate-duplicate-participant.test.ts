import { describe, expect, test } from "vitest";
import { makeCandidate } from "../src/genkit.ts";

describe("eng-candidate-duplicate-participant", () => {
  test("eng-candidate-duplicate-participant", () => {
    const cand = makeCandidate({ generator: "g", kind: "pair", participants: ["a", "a", "b"], objective: "meet" } as never);
    expect(cand.participants).toEqual(["a", "b"]);
    expect(cand.key.endsWith(":a,b")).toBe(true);
  });
});
