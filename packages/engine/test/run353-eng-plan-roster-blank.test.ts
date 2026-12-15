import { describe, expect, test } from "vitest";
import { planRoster } from "../src/plans.ts";

describe("eng-plan-roster-blank", () => {
  test("eng-plan-roster-blank", () => {
    expect(planRoster({ invited: ["a", " ", "a"], alternates: ["b"], hostId: "c" } as never)).toEqual(["a", "b", "c"]);
    expect(planRoster({ invited: [], alternates: [], hostId: undefined } as never)).toEqual([]);
  });
});
