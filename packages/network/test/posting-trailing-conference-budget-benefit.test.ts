import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["conference budget benefit", "conference budget benefit program", "conference budget provided benefit", "conference budget allowance benefit", "conference budget stipend benefit", "conference budget coverage benefit", "conference budget perk benefit program", "conference budget access benefit program", "conference budget benefit provided", "employee conference budget benefit", "conference budget benefits", "conference budget benefit included", "conference budget benefit package", "includes conference budget benefit", "free conference budget benefit", "conference budget benefit-program", "conference-budget benefit-program", "conference budget benefit plan", "conference budget benefit offered", "conference budget benefits program", "conference budget-benefit", "conference-budget benefit", "conference-budget-benefit", "conference budget-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["conference budget benefits package", "employee conference budget benefits", "conference budget benefits included", "conference-budget benefits", "conference budget benefits plan", "conference budget benefits offered", "includes conference budget benefits", "free conference budget benefits", "a conference budget benefit", "the conference budget benefit", "(conference budget benefit)", "conference budget benefit?", "conference budget benefit:", "conference\u2013budget benefit", "a conference budget benefits", "the conference budget benefits", "free conference budget benefits program", "free conference budget benefit program", "conference budget benefit available", "conference budget benefits available", "our conference budget benefit", "with conference budget benefit", "conference budget\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("conference budget benefit.").must).toEqual(onlySql);
  expect(post("conference  budget benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
