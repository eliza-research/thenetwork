import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company picnic benefit", "company picnic benefit program", "company picnic provided benefit", "company picnic allowance benefit", "company picnic stipend benefit", "company picnic coverage benefit", "company picnic perk benefit program", "company picnic access benefit program", "company picnic benefit provided", "employee company picnic benefit", "company picnic benefit program provided", "company picnic benefits", "company picnic benefit included", "company picnic benefit package", "includes company picnic benefit", "free company picnic benefit", "company picnic benefit-program", "company-picnic benefit-program", "company picnic benefit plan", "company picnic benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["company picnic benefits program", "company picnic-benefit", "company-picnic benefit", "company-picnic-benefit", "company picnic-benefit program", "company picnic benefits package", "employee company picnic benefits", "company picnic benefits included", "company-picnic benefits", "company picnic benefits plan", "company picnic benefits offered", "includes company picnic benefits", "free company picnic benefits", "a company picnic benefit", "the company picnic benefit", "(company picnic benefit)", "company picnic benefit?", "company picnic benefit:", "company picnic benefits program provided", "company\u2013picnic benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("company picnic benefit.").must).toEqual(onlySql);
  expect(post("company  picnic benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
