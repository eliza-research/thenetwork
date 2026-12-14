import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company swag benefit", "company swag benefit program", "company swag provided benefit", "company swag allowance benefit", "company swag stipend benefit", "company swag coverage benefit", "company swag perk benefit program", "company swag access benefit program", "company swag benefit provided", "employee company swag benefit", "company swag benefit program provided", "company swag benefits", "company swag benefit included", "company swag benefit package", "includes company swag benefit", "free company swag benefit", "company swag benefit-program", "company-swag benefit-program", "company swag benefit plan", "company swag benefit offered", "company swag benefits program", "company swag-benefit", "company-swag benefit", "company-swag-benefit", "company swag-benefit program", "company swag benefits package", "employee company swag benefits", "company swag benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["company-swag benefits", "company swag benefits plan", "company swag benefits offered", "includes company swag benefits", "free company swag benefits", "a company swag benefit", "the company swag benefit", "(company swag benefit)", "company swag benefit?", "company swag benefit:", "company swag benefits program provided", "company\u2013swag benefit", "a company swag benefits", "the company swag benefits", "free company swag benefits program", "includes company swag benefit program", "free company swag benefit program", "company swag benefit available", "company swag benefits available", "employee company swag benefits program", "our company swag benefit", "with company swag benefit", "company swag\u2013benefit", "company swag benefit for employees", "company swag benefits for employees", "company swag benefit for all employees", "company swag benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("company swag benefit.").must).toEqual(onlySql);
  expect(post("company  swag benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
