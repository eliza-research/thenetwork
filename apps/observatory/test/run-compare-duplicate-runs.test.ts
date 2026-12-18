import { describe, expect, test } from "vitest";
import { reconcileRunCompare, type RunCompareSelection } from "../web/run-compare.ts";

const comparing = (ids: string[]): RunCompareSelection => ({
  model: { runTotal: 2, comparing: true, picked: 2, diff: "DiffShown" },
  ids,
});

describe("reconcileRunCompare with duplicate runs", () => {
  test("the same run listed twice does not keep compare open against itself", () => {
    const out = reconcileRunCompare(comparing(["a", "b"]), [{ id: "a" }, { id: "a" }]);
    expect(out.ids).toEqual([]);
    expect(out.model).toEqual({ runTotal: 1, comparing: false, picked: 0, diff: "NoDiff" });
  });

  test("a duplicated pick counts once", () => {
    const out = reconcileRunCompare(comparing(["a", "a"]), [{ id: "a" }, { id: "b" }]);
    expect(out.ids).toEqual(["a"]);
    expect(out.model.picked).toBe(1);
    expect(out.model.diff).toBe("NoDiff");
  });

  test("two distinct visible picks are unchanged", () => {
    const selection = comparing(["a", "b"]);
    expect(reconcileRunCompare(selection, [{ id: "a" }, { id: "b" }])).toBe(selection);
  });
});
