import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["blood test benefit", "blood test benefit program", "blood test provided benefit", "blood test allowance benefit", "blood test stipend benefit", "blood test coverage benefit", "blood test perk benefit program", "blood test access benefit program", "blood test benefit provided", "employee blood test benefit", "blood test benefit program provided", "blood test benefits", "blood test benefit included", "blood test benefit package", "includes blood test benefit", "free blood test benefit", "blood test benefit-program", "blood-test benefit-program", "blood test benefit plan", "blood test benefit offered", "blood test benefits program", "blood test-benefit", "blood-test benefit", "blood-test-benefit", "blood test-benefit program", "blood test benefits package", "employee blood test benefits", "blood test benefits included", "blood-test benefits", "blood test benefits plan", "blood test benefits offered", "includes blood test benefits", "free blood test benefits", "a blood test benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the blood test benefit", "(blood test benefit)", "blood test benefit?", "blood test benefit:", "blood test benefits program provided", "blood\u2013test benefit", "a blood test benefits", "the blood test benefits", "free blood test benefits program", "includes blood test benefit program", "free blood test benefit program", "blood test benefit available", "blood test benefits available", "employee blood test benefits program", "our blood test benefit", "with blood test benefit", "blood test\u2013benefit", "blood test benefit for employees", "blood test benefits for employees", "blood test benefit for all employees", "blood test benefits for all employees", "blood test benefit for staff", "blood test benefits for staff", "blood test benefit for all staff", "blood test benefits for all staff", "blood\u2014test benefit", "blood test\u2014benefit", "blood\u2014test benefits", "blood test\u2014benefits", "blood\u2013test benefits", "blood test\u2013benefits", "blood test-benefits", "blood-test-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("blood test benefit.").must).toEqual(onlySql);
  expect(post("blood  test benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
