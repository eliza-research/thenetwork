import { describe, expect, test } from "vitest";
import { postingFromFacts } from "../src/jobs.ts";

const intent = { id: "p1", memberId: "m1", objective: "Hire: Analyst", category: "professional", details: "peon:job", horizonDays: 90, status: "active", createdAt: 1000 } as never;
const posting = (tags: string[]) => postingFromFacts(intent, [{ id: "f1", memberId: "m1", kind: "fact", value: "x", tags: ["peon:posting:p1", ...tags], scope: "matchable", provenance: "said", confidence: 1, validFrom: 1000 } as never]);

describe("postingFromFacts numeric tags", () => {
  test("a valid posting still parses", () => {
    const p = posting(["peon:pay:90-120", "peon:openings:2", "peon:seniority:3", "peon:must:sql:3", "peon:nice:python", "peon:sponsors:yes"]);
    expect([p.payMin, p.payMax, p.openings, p.seniority]).toEqual([90, 120, 2, 3]);
    expect(p.must).toEqual([{ skill: "sql", level: 3 }]);
    expect(p.sponsors).toBe(true);
  });
  test("blank, non-finite or reversed pay is no range, not NaN or zero-bound", () => {
    for (const pay of ["peon:pay:-120", "peon:pay:90-", "peon:pay:abc-def", "peon:pay:90-Infinity", "peon:pay:120-90", "peon:pay:-5-90"]) {
      const p = posting([pay]);
      expect([p.payMin, p.payMax]).toEqual([0, 0]);
    }
  });
  test("openings must be a whole count in range", () => {
    for (const n of ["0", "-2", "2.5", "Infinity", "abc"]) expect(posting([`peon:openings:${n}`]).openings).toBe(1);
    expect(posting(["peon:openings:50"]).openings).toBe(50);
  });
  test("blank or out-of-range seniority stays unset", () => {
    for (const n of ["", "0", "6", "abc", "Infinity"]) expect(posting([`peon:seniority:${n}`]).seniority).toBeUndefined();
  });
  test("a blank or non-finite must level falls back like a missing level, nice tags dedupe", () => {
    const p = posting(["peon:must:sql:", "peon:must:python:Infinity", "peon:nice:go", "peon:nice:go", "peon:nice:"]);
    expect(p.must).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
    expect(p.nice).toEqual(["go"]);
  });
  test("must and nice skills read in the canonical slug form the writer stores", () => {
    const p = posting(["peon:must: sql :3", "peon:must:SQL:2", "peon:nice: Python ", "peon:nice:python"]);
    expect(p.must).toEqual([{ skill: "sql", level: 3 }]);
    expect(p.nice).toEqual(["python"]);
  });
  test("sponsors reads canonically", () => {
    expect(posting(["peon:sponsors:Yes"]).sponsors).toBe(true);
    expect(posting(["peon:sponsors:no"]).sponsors).toBe(false);
  });
});
