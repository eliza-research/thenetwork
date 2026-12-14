import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dental care benefit", "dental care benefit program", "dental care provided benefit", "dental care allowance benefit", "dental care stipend benefit", "dental care coverage benefit", "dental care perk benefit program", "dental care access benefit program", "dental care benefit provided", "employee dental care benefit", "dental care benefit program provided", "dental care benefits", "dental care benefit included", "dental care benefit package", "includes dental care benefit", "free dental care benefit", "dental care benefit-program", "dental-care benefit-program", "dental care benefit plan", "dental care benefit offered", "dental care benefits program", "dental care-benefit", "dental-care benefit", "dental-care-benefit", "dental care-benefit program", "dental care benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee dental care benefits", "dental care benefits included", "dental-care benefits", "dental care benefits plan", "dental care benefits offered", "includes dental care benefits", "free dental care benefits", "a dental care benefit", "the dental care benefit", "(dental care benefit)", "dental care benefit?", "dental care benefit:", "dental care benefits program provided", "dental\u2013care benefit", "a dental care benefits", "the dental care benefits", "free dental care benefits program", "includes dental care benefit program", "free dental care benefit program", "dental care benefit available", "dental care benefits available", "employee dental care benefits program", "our dental care benefit", "with dental care benefit", "dental care\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dental care benefit.").must).toEqual(onlySql);
  expect(post("dental  care benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
