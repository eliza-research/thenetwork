import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cat care benefit", "cat care benefit program", "cat care provided benefit", "cat care allowance benefit", "cat care stipend benefit", "cat care coverage benefit", "cat care perk benefit program", "cat care access benefit program", "cat care benefit provided", "employee cat care benefit", "cat care benefit program provided", "cat care benefits", "cat care benefit included", "cat care benefit package", "includes cat care benefit", "free cat care benefit", "cat care benefit-program", "cat-care benefit-program", "cat care benefit plan", "cat care benefit offered", "cat care benefits program", "cat care-benefit", "cat-care benefit", "cat-care-benefit", "cat care-benefit program", "cat care benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee cat care benefits", "cat care benefits included", "cat-care benefits", "cat care benefits plan", "cat care benefits offered", "includes cat care benefits", "free cat care benefits", "a cat care benefit", "the cat care benefit", "(cat care benefit)", "cat care benefit?", "cat care benefit:", "cat care benefits program provided", "cat\u2013care benefit", "a cat care benefits", "the cat care benefits", "free cat care benefits program", "includes cat care benefit program", "free cat care benefit program", "cat care benefit available", "cat care benefits available", "employee cat care benefits program", "our cat care benefit", "with cat care benefit", "cat care\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cat care benefit.").must).toEqual(onlySql);
  expect(post("cat  care benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
