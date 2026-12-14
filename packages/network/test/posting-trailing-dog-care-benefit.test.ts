import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dog care benefit", "dog care benefit program", "dog care provided benefit", "dog care allowance benefit", "dog care stipend benefit", "dog care coverage benefit", "dog care perk benefit program", "dog care access benefit program", "dog care benefit provided", "employee dog care benefit", "dog care benefit program provided", "dog care benefits", "dog care benefit included", "dog care benefit package", "includes dog care benefit", "free dog care benefit", "dog care benefit-program", "dog-care benefit-program", "dog care benefit plan", "dog care benefit offered", "dog care benefits program", "dog care-benefit", "dog-care benefit", "dog-care-benefit", "dog care-benefit program", "dog care benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee dog care benefits", "dog care benefits included", "dog-care benefits", "dog care benefits plan", "dog care benefits offered", "includes dog care benefits", "free dog care benefits", "a dog care benefit", "the dog care benefit", "(dog care benefit)", "dog care benefit?", "dog care benefit:", "dog care benefits program provided", "dog\u2013care benefit", "a dog care benefits", "the dog care benefits", "free dog care benefits program", "includes dog care benefit program", "free dog care benefit program", "dog care benefit available", "dog care benefits available", "employee dog care benefits program", "our dog care benefit", "with dog care benefit", "dog care\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dog care benefit.").must).toEqual(onlySql);
  expect(post("dog  care benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
