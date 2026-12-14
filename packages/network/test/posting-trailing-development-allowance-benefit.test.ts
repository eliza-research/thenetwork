import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["development allowance benefit", "development allowance benefit program", "development allowance provided benefit", "development allowance allowance benefit", "development allowance stipend benefit", "development allowance coverage benefit", "development allowance benefit provided", "employee development allowance benefit", "development allowance benefits", "development allowance benefit included", "development-allowance benefit", "development-allowance benefit program", "development allowance benefit package", "includes development allowance benefit", "free development allowance benefit", "development allowance benefit-program", "development-allowance benefit-program", "development allowance-benefit", "development-allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["development allowance-benefit program", "development allowance benefit plan", "development allowance benefit offered", "development allowance benefits program", "development allowance benefits package", "employee development allowance benefits", "development allowance benefits included", "development-allowance benefits", "development allowance benefits plan", "development allowance benefits offered", "includes development allowance benefits", "free development allowance benefits", "a development allowance benefit", "the development allowance benefit", "(development allowance benefit)", "development allowance benefit?", "development allowance benefit:", "development\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("development allowance benefit.").must).toEqual(onlySql);
  expect(post("development  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
