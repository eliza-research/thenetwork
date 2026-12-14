import { describe, expect, test } from "vitest";
import { peonJudge } from "../src/packs/business/judge.ts";

describe("peon judge pack", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(peonJudge)).toBe(true);
    expect(Object.isFrozen(peonJudge.rubric)).toBe(true);
    expect(Object.isFrozen(peonJudge.rubric.compact)).toBe(true);
    expect(() => { (peonJudge as Record<string, unknown>).hardGate = () => false; }).toThrow(TypeError);
  });
});
