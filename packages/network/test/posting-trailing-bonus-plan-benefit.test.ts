import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bonus plan benefit", "bonus plan benefit program", "bonus plan provided benefit", "bonus plan allowance benefit", "bonus plan stipend benefit", "bonus plan coverage benefit", "bonus plan perk benefit program", "bonus plan access benefit program", "bonus plan benefit provided", "employee bonus plan benefit", "bonus plan benefit program provided", "bonus plan benefits", "bonus plan benefit included", "bonus plan benefit package", "includes bonus plan benefit", "free bonus plan benefit", "bonus plan benefit-program", "bonus-plan benefit-program", "bonus plan benefit plan", "bonus plan benefit offered", "bonus plan benefits program", "bonus plan-benefit", "bonus-plan benefit", "bonus-plan-benefit", "bonus plan-benefit program", "bonus plan benefits package", "employee bonus plan benefits", "bonus plan benefits included", "bonus-plan benefits", "bonus plan benefits plan", "bonus plan benefits offered", "includes bonus plan benefits", "free bonus plan benefits", "a bonus plan benefit", "the bonus plan benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(bonus plan benefit)", "bonus plan benefit?", "bonus plan benefit:", "bonus plan benefits program provided", "bonus\u2013plan benefit", "a bonus plan benefits", "the bonus plan benefits", "free bonus plan benefits program", "includes bonus plan benefit program", "free bonus plan benefit program", "bonus plan benefit available", "bonus plan benefits available", "employee bonus plan benefits program", "our bonus plan benefit", "with bonus plan benefit", "bonus plan\u2013benefit", "bonus plan benefit for employees", "bonus plan benefits for employees", "bonus plan benefit for all employees", "bonus plan benefits for all employees", "bonus plan benefit for staff", "bonus plan benefits for staff", "bonus plan benefit for all staff", "bonus plan benefits for all staff", "bonus\u2014plan benefit", "bonus plan\u2014benefit", "bonus\u2014plan benefits", "bonus plan\u2014benefits", "bonus\u2013plan benefits", "bonus plan\u2013benefits", "bonus plan-benefits", "bonus-plan-benefits", "bonus plan-benefits program", "bonus-plan benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bonus plan benefit.").must).toEqual(onlySql);
  expect(post("bonus  plan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
