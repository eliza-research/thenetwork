import { describe, expect, test } from "vitest";
import { circleEvidence } from "../src/match/circles.ts";

describe("eng-circle-single-uncertainty", () => {
  test("eng-circle-single-uncertainty", () => {
    const prof = (id: string, standing: number) => ({ id, memberId: id, ordinal: standing, standing, uncertainty: 3 }) as never;
    expect(circleEvidence([prof("a", 1)], () => 1).uncertaintyTotal).toBe(3);
    expect(circleEvidence([prof("a", 1), prof("b", 2)], () => 1).uncertaintyTotal).toBe(6);
    const tiedA = { id: "a", memberId: "a", ordinal: 1, standing: 1, uncertainty: 3 } as never; const tiedB = { id: "b", memberId: "b", ordinal: 1, standing: 1, uncertainty: 10 } as never; expect(circleEvidence([tiedA, tiedB], () => 1).uncertaintyTotal).toBe(3);
  });
});
