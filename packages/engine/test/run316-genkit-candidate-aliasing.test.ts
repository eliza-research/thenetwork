import { describe, expect, test } from "vitest";
import { makeCandidate } from "../src/genkit.ts";

describe("genkit-candidate-aliasing", () => {
  test("genkit-candidate-aliasing", () => {
    const participants = ["a", "b"];
    const cand = makeCandidate({ generator: "g", kind: "intro", participants, objective: "meet" } as never);
    participants.push("c");
    expect(cand.participants).toEqual(["a", "b"]);
  });
});
