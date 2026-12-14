import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["commission plan benefit", "commission plan benefit program", "commission plan provided benefit", "commission plan allowance benefit", "commission plan stipend benefit", "commission plan coverage benefit", "commission plan perk benefit program", "commission plan access benefit program", "commission plan benefit provided", "employee commission plan benefit", "commission plan benefit program provided", "commission plan benefits", "commission plan benefit included", "commission plan benefit package", "includes commission plan benefit", "free commission plan benefit", "commission plan benefit-program", "commission-plan benefit-program", "commission plan benefit plan", "commission plan benefit offered", "commission plan benefits program", "commission plan-benefit", "commission-plan benefit", "commission-plan-benefit", "commission plan-benefit program", "commission plan benefits package", "employee commission plan benefits", "commission plan benefits included", "commission-plan benefits", "commission plan benefits plan", "commission plan benefits offered", "includes commission plan benefits", "free commission plan benefits", "a commission plan benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the commission plan benefit", "(commission plan benefit)", "commission plan benefit?", "commission plan benefit:", "commission\u2013plan benefit", "a commission plan benefits", "the commission plan benefits", "free commission plan benefits program", "includes commission plan benefit program", "free commission plan benefit program", "commission plan benefit available", "commission plan benefits available", "our commission plan benefit", "with commission plan benefit", "commission plan\u2013benefit", "commission plan benefit for employees", "commission plan benefits for employees", "commission plan benefit for staff", "commission plan benefits for staff", "commission plan benefit for all staff", "commission plan benefits for all staff", "commission\u2014plan benefit", "commission plan\u2014benefit", "commission\u2014plan benefits", "commission plan\u2014benefits", "commission\u2013plan benefits", "commission plan\u2013benefits", "commission plan-benefits", "commission-plan-benefits", "commission plan-benefits program", "commission-plan benefits program", "commission plan benefit for all employees", "commission plan benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("commission plan benefit.").must).toEqual(onlySql);
  expect(post("commission  plan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
