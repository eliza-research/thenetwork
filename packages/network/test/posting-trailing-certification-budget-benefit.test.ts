import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["certification budget benefit", "certification budget benefit program", "certification budget provided benefit", "certification budget allowance benefit", "certification budget stipend benefit", "certification budget coverage benefit", "certification budget benefit provided", "employee certification budget benefit", "certification budget benefits", "certification budget benefit included", "certification budget benefit package", "includes certification budget benefit", "free certification budget benefit", "certification budget benefit-program", "certification-budget benefit-program", "certification budget benefit plan", "certification budget benefit offered", "certification budget benefits program", "certification budget-benefit", "certification-budget benefit", "certification-budget-benefit", "certification budget-benefit program", "certification budget benefits package", "employee certification budget benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["certification budget benefits included", "certification-budget benefits", "certification budget benefits plan", "certification budget benefits offered", "includes certification budget benefits", "free certification budget benefits", "a certification budget benefit", "the certification budget benefit", "(certification budget benefit)", "certification budget benefit?", "certification budget benefit:", "certification\u2013budget benefit", "a certification budget benefits", "the certification budget benefits", "certification budget benefit available", "certification budget benefits available", "our certification budget benefit", "with certification budget benefit", "certification budget\u2013benefit", "certification budget benefit for staff", "certification budget benefits for staff", "certification\u2014budget benefit", "certification budget\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("certification budget benefit.").must).toEqual(onlySql);
  expect(post("certification  budget benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
