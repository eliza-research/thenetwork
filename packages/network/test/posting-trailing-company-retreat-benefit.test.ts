import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company retreat benefit", "company retreat benefit program", "company retreat provided benefit", "company retreat allowance benefit", "company retreat stipend benefit", "company retreat coverage benefit", "company retreat perk benefit program", "company retreat access benefit program", "company retreat benefit provided", "employee company retreat benefit", "company retreat benefit program provided", "company retreat benefits", "company retreat benefit included", "company retreat benefit package", "includes company retreat benefit", "free company retreat benefit", "company retreat benefit-program", "company-retreat benefit-program", "company retreat benefit plan", "company retreat benefit offered", "company retreat benefits program", "company retreat-benefit", "company-retreat benefit", "company-retreat-benefit", "company retreat-benefit program", "company retreat benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee company retreat benefits", "company retreat benefits included", "company-retreat benefits", "company retreat benefits plan", "company retreat benefits offered", "includes company retreat benefits", "free company retreat benefits", "a company retreat benefit", "the company retreat benefit", "(company retreat benefit)", "company retreat benefit?", "company retreat benefit:", "company\u2013retreat benefit", "a company retreat benefits", "the company retreat benefits", "free company retreat benefits program", "includes company retreat benefit program", "free company retreat benefit program", "company retreat benefit available", "company retreat benefits available", "our company retreat benefit", "with company retreat benefit", "company retreat\u2013benefit", "company retreat benefit for employees", "company retreat benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("company retreat benefit.").must).toEqual(onlySql);
  expect(post("company  retreat benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
