import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["swag package benefit", "swag package benefit program", "swag package provided benefit", "swag package allowance benefit", "swag package stipend benefit", "swag package coverage benefit", "swag package perk benefit program", "swag package access benefit program", "swag package benefit provided", "employee swag package benefit", "swag package benefit program provided", "swag package benefits", "swag package benefit included", "swag package benefit package", "includes swag package benefit", "free swag package benefit", "swag package benefit-program", "swag-package benefit-program", "swag package benefit plan", "swag package benefit offered", "swag package benefits program", "swag package-benefit", "swag-package benefit", "swag-package-benefit", "swag package-benefit program", "swag package benefits package", "employee swag package benefits", "swag package benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["swag-package benefits", "swag package benefits plan", "swag package benefits offered", "includes swag package benefits", "free swag package benefits", "a swag package benefit", "the swag package benefit", "(swag package benefit)", "swag package benefit?", "swag package benefit:", "swag package benefits program provided", "swag\u2013package benefit", "a swag package benefits", "the swag package benefits", "free swag package benefits program", "includes swag package benefit program", "free swag package benefit program", "swag package benefit available", "swag package benefits available", "employee swag package benefits program", "our swag package benefit", "with swag package benefit", "swag package\u2013benefit", "swag package benefit for employees", "swag package benefits for employees", "swag package benefit for all employees", "swag package benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("swag package benefit.").must).toEqual(onlySql);
  expect(post("swag  package benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
