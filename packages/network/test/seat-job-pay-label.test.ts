import { describe, expect, test } from "vitest";
import { seatJob } from "../src/jobs.ts";

const job = (tags: string[]) => seatJob({
  intents: [{ id: "i1", memberId: "seat1", objective: "Hire: Analyst", details: "peon:job" } as never],
  facets: [{ id: "f1", memberId: "seat1", tags } as never],
}, "seat1");

describe("seatJob seat copy fields", () => {
  test("a valid pay range, mode and must still parse", () => {
    const j = job(["peon:pay:90-120", "peon:mode:remote", "peon:must:sql:3"]);
    expect(j.pay).toBe("$90k-$120k");
    expect(j.where).toBe("remote");
    expect(j.must).toEqual([{ skill: "sql", level: 3 }]);
  });
  test("blank, non-finite or reversed pay is not shown to the candidate", () => {
    for (const pay of ["-120", "90-", "abc-def", "90-Infinity", "120-90"]) {
      expect(job([`peon:pay:${pay}`]).pay).toBeUndefined();
    }
  });
  test("mode reads canonically and a blank must level falls back", () => {
    const j = job(["peon:mode:Remote", "peon:must:sql:", "peon:must:python:Infinity"]);
    expect(j.where).toBe("remote");
    expect(j.must).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
  });
});
