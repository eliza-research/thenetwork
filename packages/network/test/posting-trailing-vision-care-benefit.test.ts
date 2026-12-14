import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vision care benefit", "vision care benefit program", "vision care provided benefit", "vision care allowance benefit", "vision care stipend benefit", "vision care coverage benefit", "vision care perk benefit program", "vision care access benefit program", "vision care benefit provided", "employee vision care benefit", "vision care benefit program provided", "vision care benefits", "vision care benefit included", "vision care benefit package", "includes vision care benefit", "free vision care benefit", "vision care benefit-program", "vision-care benefit-program", "vision care benefit plan", "vision care benefit offered", "vision care benefits program", "vision care-benefit", "vision-care benefit", "vision-care-benefit", "vision care-benefit program", "vision care benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee vision care benefits", "vision care benefits included", "vision-care benefits", "vision care benefits plan", "vision care benefits offered", "includes vision care benefits", "free vision care benefits", "a vision care benefit", "the vision care benefit", "(vision care benefit)", "vision care benefit?", "vision care benefit:", "vision care benefits program provided", "vision\u2013care benefit", "a vision care benefits", "the vision care benefits", "free vision care benefits program", "includes vision care benefit program", "free vision care benefit program", "vision care benefit available", "vision care benefits available", "employee vision care benefits program", "our vision care benefit", "with vision care benefit", "vision care\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vision care benefit.").must).toEqual(onlySql);
  expect(post("vision  care benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
