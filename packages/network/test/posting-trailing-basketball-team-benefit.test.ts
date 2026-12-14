import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["basketball team benefit", "basketball team benefit program", "basketball team provided benefit", "basketball team allowance benefit", "basketball team stipend benefit", "basketball team coverage benefit", "basketball team perk benefit program", "basketball team access benefit program", "basketball team benefit provided", "employee basketball team benefit", "basketball team benefit program provided", "basketball team benefits", "basketball team benefit included", "basketball team benefit package", "includes basketball team benefit", "free basketball team benefit", "basketball team benefit-program", "basketball-team benefit-program", "basketball team benefit plan", "basketball team benefit offered", "basketball team benefits program", "basketball team-benefit", "basketball-team benefit", "basketball-team-benefit", "basketball team-benefit program", "basketball team benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee basketball team benefits", "basketball team benefits included", "basketball-team benefits", "basketball team benefits plan", "basketball team benefits offered", "includes basketball team benefits", "free basketball team benefits", "a basketball team benefit", "the basketball team benefit", "(basketball team benefit)", "basketball team benefit?", "basketball team benefit:", "basketball\u2013team benefit", "a basketball team benefits", "the basketball team benefits", "free basketball team benefits program", "includes basketball team benefit program", "free basketball team benefit program", "basketball team benefit available", "basketball team benefits available", "our basketball team benefit", "with basketball team benefit", "basketball team\u2013benefit", "basketball team benefit for employees", "basketball team benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("basketball team benefit.").must).toEqual(onlySql);
  expect(post("basketball  team benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
