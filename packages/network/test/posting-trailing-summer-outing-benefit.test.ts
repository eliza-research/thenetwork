import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["summer outing benefit", "summer outing benefit program", "summer outing provided benefit", "summer outing allowance benefit", "summer outing stipend benefit", "summer outing coverage benefit", "summer outing perk benefit program", "summer outing access benefit program", "summer outing benefit provided", "employee summer outing benefit", "summer outing benefit program provided", "summer outing benefits", "summer outing benefit included", "summer outing benefit package", "includes summer outing benefit", "free summer outing benefit", "summer outing benefit-program", "summer-outing benefit-program", "summer outing benefit plan", "summer outing benefit offered", "summer outing benefits program", "summer outing-benefit", "summer-outing benefit", "summer-outing-benefit", "summer outing-benefit program", "summer outing benefits package", "employee summer outing benefits", "summer outing benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["summer-outing benefits", "summer outing benefits plan", "summer outing benefits offered", "includes summer outing benefits", "free summer outing benefits", "a summer outing benefit", "the summer outing benefit", "(summer outing benefit)", "summer outing benefit?", "summer outing benefit:", "summer outing benefits program provided", "summer\u2013outing benefit", "a summer outing benefits", "the summer outing benefits", "free summer outing benefits program", "includes summer outing benefit program", "free summer outing benefit program", "summer outing benefit available", "summer outing benefits available", "employee summer outing benefits program", "our summer outing benefit", "with summer outing benefit", "summer outing\u2013benefit", "summer outing benefit for employees", "summer outing benefits for employees", "summer outing benefit for all employees", "summer outing benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("summer outing benefit.").must).toEqual(onlySql);
  expect(post("summer  outing benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
