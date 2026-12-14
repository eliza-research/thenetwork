import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["education allowance benefit", "education allowance benefit program", "education allowance provided benefit", "education allowance allowance benefit", "education allowance stipend benefit", "education allowance coverage benefit", "education allowance perk benefit program", "education allowance benefit provided", "employee education allowance benefit", "education allowance benefits", "education allowance benefit included", "education-allowance benefit", "education-allowance benefit program", "education allowance benefit package", "includes education allowance benefit", "free education allowance benefit", "education allowance benefit-program", "education-allowance benefit-program", "education allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["education-allowance-benefit", "education allowance-benefit program", "education allowance benefit plan", "education allowance benefit offered", "education allowance benefits program", "education allowance benefits package", "employee education allowance benefits", "education allowance benefits included", "education-allowance benefits", "education allowance benefits plan", "education allowance benefits offered", "includes education allowance benefits", "free education allowance benefits", "a education allowance benefit", "the education allowance benefit", "(education allowance benefit)", "education allowance benefit?", "education allowance benefit:", "education\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("education allowance benefit.").must).toEqual(onlySql);
  expect(post("education  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
