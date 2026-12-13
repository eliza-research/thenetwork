import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["sabbatical leave", "paid sabbatical leave", "sabbatical policy", "sabbatical benefit", "extended sabbatical", "generous sabbatical leave"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["sabbatical leave policy", "extended sabbatical leave"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("sabbatical coverage").must).toEqual([...onlySql, { skill: "sabbatical_coverage", level: 2 }]);
  expect(post("leave administration").must).toEqual([...onlySql, { skill: "leave_administration", level: 2 }]);
  expect(post("policy writing").must).toEqual([...onlySql, { skill: "policy_writing", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
