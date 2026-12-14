import { describe, expect, test } from "vitest";
import { reconcileRunCompare } from "../web/run-compare.ts";

const comparing = (ids: string[], picked = ids.length) => ({
  model: { runTotal: 2, comparing: true, picked, diff: "DiffShown" as const },
  ids,
});

describe("reconcileRunCompare duplicate ids", () => {
  test("the same run picked twice is one pick, not a shown diff", () => {
    const next = reconcileRunCompare(comparing(["run-a", "run-a"]), [
      { id: "run-a" },
      { id: "run-b" },
    ]);
    expect(next.ids).toEqual(["run-a"]);
    expect(next.model.picked).toBe(1);
    expect(next.model.diff).toBe("NoDiff");
  });

  test("one run listed twice is not two visible runs", () => {
    const next = reconcileRunCompare(comparing(["run-a", "run-b"]), [
      { id: "run-a" },
      { id: "run-a" },
    ]);
    expect(next.ids).toEqual([]);
    expect(next.model).toEqual({
      runTotal: 1,
      comparing: false,
      picked: 0,
      diff: "NoDiff",
    });
  });
});
