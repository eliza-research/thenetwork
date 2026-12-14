import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["home care benefit", "home care benefit program", "home care provided benefit", "home care allowance benefit", "home care stipend benefit", "home care coverage benefit", "home care perk benefit program", "home care access benefit program", "home care benefit provided", "employee home care benefit", "home care benefit program provided", "home care benefits", "home care benefit included", "home care benefit package", "includes home care benefit", "free home care benefit", "home care benefit-program", "home-care benefit-program", "home care benefit plan", "home care benefit offered", "home care benefits program", "home care-benefit", "home-care benefit", "home-care-benefit", "home care-benefit program", "home care benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee home care benefits", "home care benefits included", "home-care benefits", "home care benefits plan", "home care benefits offered", "includes home care benefits", "free home care benefits", "a home care benefit", "the home care benefit", "(home care benefit)", "home care benefit?", "home care benefit:", "home care benefits program provided", "home\u2013care benefit", "a home care benefits", "the home care benefits", "free home care benefits program", "includes home care benefit program", "free home care benefit program", "home care benefit available", "home care benefits available", "employee home care benefits program", "our home care benefit", "with home care benefit", "home care\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("home care benefit.").must).toEqual(onlySql);
  expect(post("home  care benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
