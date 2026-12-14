import { describe, expect, test } from "vitest";
import { mustChecks } from "../src/packs/business/match.ts";

describe("eng-mustchecks-duplicate-skill", () => {
  test("eng-mustchecks-duplicate-skill", () => {
    const cand = { skills: new Map([["go", { level: 3, evidence: "verified" }]]) } as never;
    const job = { must: [{ skill: "go", min: 2 }, { skill: "go", min: 4 }] } as never;
    expect(mustChecks(cand, job)).toEqual([{ skill: "go", status: "partial" }]); expect(mustChecks(cand, { must: [{ skill: "go", min: 2 }] } as never)).toEqual([{ skill: "go", status: "met" }]);
  });
});
