import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rent assistance benefit", "rent assistance benefit program", "rent assistance provided benefit", "rent assistance allowance benefit", "rent assistance stipend benefit", "rent assistance coverage benefit", "rent assistance perk benefit program", "rent assistance access benefit program", "rent assistance benefit provided", "employee rent assistance benefit", "rent assistance benefit program provided", "rent assistance benefits", "rent assistance benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["rent-assistance benefit", "rent-assistance benefit program", "rent assistance benefit package", "includes rent assistance benefit", "free rent assistance benefit", "rent assistance benefit-program", "rent-assistance benefit-program", "rent assistance-benefit", "rent-assistance-benefit", "rent assistance-benefit program", "rent assistance benefit plan", "rent assistance benefit offered", "rent assistance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rent assistance benefit.").must).toEqual(onlySql);
  expect(post("rent  assistance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
