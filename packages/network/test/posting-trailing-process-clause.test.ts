import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing location clause is not a must-have skill", () => {
  expect(post("location: Austin").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("location: Austin, TX").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing apply-by or interview-process clause is not a must-have skill", () => {
  expect(post("apply by Friday").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("interview process: 3 rounds").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("interview process: phone, onsite").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a plain skill list is unchanged", () => {
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});
