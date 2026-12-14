import { describe, expect, test } from "vitest";
import { mustMarks, seatJob } from "../src/jobs.ts";

const seat = "seat1" as never;
const facets = (tags: string[]) => [{ memberId: seat, tags }] as never;

describe("seatJob duplicate must tags", () => {
  test("a repeated must-have skill counts once at its highest level", () => {
    const job = seatJob({ facets: facets(["peon:must:python:2", "peon:must:python:3", "peon:must:sql:2"]), intents: [] }, seat);
    expect(job.must).toEqual([{ skill: "python", level: 3 }, { skill: "sql", level: 2 }]);
    const marks = mustMarks({ facets: facets(["peon:skill:python:3", "peon:skill:sql:1"]) }, seat, job);
    expect(marks).toEqual([{ skill: "python", met: true }, { skill: "sql", met: false }]);
  });

  test("plain must tags read as before", () => {
    const job = seatJob({ facets: facets(["peon:must:python:2", "peon:must:sql"]), intents: [] }, seat);
    expect(job.must).toEqual([{ skill: "python", level: 2 }, { skill: "sql", level: 2 }]);
    expect(seatJob({ facets: facets([]), intents: [] }, seat).must).toEqual([]);
  });
});
