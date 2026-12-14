import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rent stipend benefit", "rent stipend benefit program", "rent stipend provided benefit", "rent stipend allowance benefit", "rent stipend stipend benefit", "rent stipend coverage benefit", "rent stipend perk benefit program", "rent stipend access benefit program", "rent stipend benefit provided", "employee rent stipend benefit", "rent stipend benefit program provided", "rent stipend benefits", "rent stipend benefit included", "rent stipend benefit package", "includes rent stipend benefit", "free rent stipend benefit", "rent stipend benefit-program", "rent-stipend benefit-program", "rent stipend benefit plan", "rent stipend benefit offered", "rent stipend benefits program", "rent stipend-benefit", "rent-stipend benefit", "rent-stipend-benefit", "rent stipend-benefit program", "rent stipend benefits package", "employee rent stipend benefits", "rent stipend benefits included", "rent-stipend benefits", "rent stipend benefits plan", "rent stipend benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes rent stipend benefits", "free rent stipend benefits", "a rent stipend benefit", "the rent stipend benefit", "(rent stipend benefit)", "rent stipend benefit?", "rent stipend benefit:", "rent stipend benefits program provided", "rent\u2013stipend benefit", "a rent stipend benefits", "the rent stipend benefits", "free rent stipend benefits program", "includes rent stipend benefit program", "free rent stipend benefit program", "rent stipend benefit available", "rent stipend benefits available", "employee rent stipend benefits program", "our rent stipend benefit", "with rent stipend benefit", "rent stipend\u2013benefit", "rent stipend benefit for employees", "rent stipend benefits for employees", "rent stipend benefit for all employees", "rent stipend benefits for all employees", "rent stipend benefit for staff", "rent stipend benefits for staff", "rent stipend benefit for all staff", "rent stipend benefits for all staff", "rent\u2014stipend benefit", "rent stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rent stipend benefit.").must).toEqual(onlySql);
  expect(post("rent  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
