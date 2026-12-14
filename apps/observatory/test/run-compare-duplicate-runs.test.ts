import { describe, expect, test } from "vitest";
import { reconcileRunCompare } from "../web/run-compare.ts";
import { initial } from "../../../packages/core/src/generated/consolePanels.ts";

describe("reconcileRunCompare duplicated runs", () => {
  test("one run listed twice is one run, and a duplicated pick is one pick", () => {
    const empty = { model: initial.runs, ids: [] as string[] };
    expect(reconcileRunCompare(empty, [{ id: "a" }, { id: "a" }]).model.runTotal).toBe(1);
    const picked = { model: { ...initial.runs, runTotal: 2 }, ids: ["a", "a"] };
    expect(reconcileRunCompare(picked, [{ id: "a" }, { id: "b" }]).ids).toEqual(["a"]);
  });

  test("distinct runs and picks keep their reading", () => {
    const empty = { model: initial.runs, ids: [] as string[] };
    expect(reconcileRunCompare(empty, [{ id: "a" }, { id: "b" }]).model.runTotal).toBe(2);
    const picked = { model: { ...initial.runs, runTotal: 2 }, ids: ["a", "b"] };
    expect(reconcileRunCompare(picked, [{ id: "a" }, { id: "b" }]).ids).toEqual(["a", "b"]);
  });
});
