import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hsa contribution", "employer hsa contribution", "hsa match", "fsa contribution", "retirement contribution", "matching contribution"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employer hsa match", "401k contribution"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("hsa administration").must).toEqual([...onlySql, { skill: "hsa_administration", level: 2 }]);
  expect(post("retirement planning").must).toEqual([...onlySql, { skill: "retirement_planning", level: 2 }]);
  expect(post("contribution accounting").must).toEqual([...onlySql, { skill: "contribution_accounting", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
