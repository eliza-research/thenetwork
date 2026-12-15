import { describe, expect, test } from "vitest";
import { cofounderJudgeContext } from "../src/packs/business/judge.ts";

describe("eng-cofounder-judge-pair-shape", () => {
  test("eng-cofounder-judge-pair-shape", () => {
    const w = {} as never;
    expect(cofounderJudgeContext(w, { participants: ["a", "a"] } as never)).toEqual({ context: { error: "not a cofounder intro" }, refs: {} });
    expect(cofounderJudgeContext(w, { participants: ["a", "b", "c"] } as never)).toEqual({ context: { error: "not a cofounder intro" }, refs: {} });
  });
});
