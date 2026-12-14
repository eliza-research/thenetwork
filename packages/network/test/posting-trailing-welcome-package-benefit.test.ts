import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["welcome package benefit", "welcome package benefit program", "welcome package provided benefit", "welcome package allowance benefit", "welcome package stipend benefit", "welcome package coverage benefit", "welcome package perk benefit program", "welcome package access benefit program", "welcome package benefit provided", "employee welcome package benefit", "welcome package benefit program provided", "welcome package benefits", "welcome package benefit included", "welcome package benefit package", "includes welcome package benefit", "free welcome package benefit", "welcome package benefit-program", "welcome-package benefit-program", "welcome package benefit plan", "welcome package benefit offered", "welcome package benefits program", "welcome package-benefit", "welcome-package benefit", "welcome-package-benefit", "welcome package-benefit program", "welcome package benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee welcome package benefits", "welcome package benefits included", "welcome-package benefits", "welcome package benefits plan", "welcome package benefits offered", "includes welcome package benefits", "free welcome package benefits", "a welcome package benefit", "the welcome package benefit", "(welcome package benefit)", "welcome package benefit?", "welcome package benefit:", "welcome\u2013package benefit", "a welcome package benefits", "the welcome package benefits", "free welcome package benefits program", "includes welcome package benefit program", "free welcome package benefit program", "welcome package benefit available", "welcome package benefits available", "our welcome package benefit", "with welcome package benefit", "welcome package\u2013benefit", "welcome package benefit for employees", "welcome package benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("welcome package benefit.").must).toEqual(onlySql);
  expect(post("welcome  package benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
