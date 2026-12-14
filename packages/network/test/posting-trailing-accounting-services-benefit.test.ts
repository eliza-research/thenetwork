import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["accounting services benefit", "accounting services benefit program", "accounting services provided benefit", "accounting services allowance benefit", "accounting services stipend benefit", "accounting services coverage benefit", "accounting services perk benefit program", "accounting services benefit provided", "employee accounting services benefit", "accounting services benefits", "accounting services benefit included", "accounting services benefit package", "includes accounting services benefit", "free accounting services benefit", "accounting services benefit-program", "accounting-services benefit-program", "accounting services benefit plan", "accounting services benefit offered", "accounting services benefits program", "accounting services-benefit", "accounting-services benefit", "accounting-services-benefit", "accounting services-benefit program", "accounting services benefits package", "employee accounting services benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["accounting services benefits included", "accounting-services benefits", "accounting services benefits plan", "accounting services benefits offered", "includes accounting services benefits", "free accounting services benefits", "a accounting services benefit", "the accounting services benefit", "(accounting services benefit)", "accounting services benefit?", "accounting services benefit:", "accounting\u2013services benefit", "a accounting services benefits", "the accounting services benefits", "free accounting services benefit program", "accounting services benefit available", "accounting services benefits available", "our accounting services benefit", "with accounting services benefit", "accounting services\u2013benefit", "accounting services benefit for staff", "accounting services benefits for staff", "accounting\u2014services benefit", "accounting services\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("accounting services benefit.").must).toEqual(onlySql);
  expect(post("accounting  services benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
