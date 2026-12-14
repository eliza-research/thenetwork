import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["adoption leave benefit", "adoption leave benefit program", "adoption leave provided benefit", "adoption leave allowance benefit", "adoption leave stipend benefit", "adoption leave coverage benefit", "adoption leave perk benefit program", "adoption leave access benefit program", "adoption leave benefit provided", "employee adoption leave benefit", "adoption leave benefit program provided", "adoption leave benefits", "adoption leave benefit included", "adoption leave benefit package", "includes adoption leave benefit", "free adoption leave benefit", "adoption leave benefit-program", "adoption-leave benefit-program", "adoption leave benefit plan", "adoption leave benefit offered", "adoption leave benefits program", "adoption leave-benefit", "adoption-leave benefit", "adoption-leave-benefit", "adoption leave-benefit program", "adoption leave benefits package", "employee adoption leave benefits", "adoption leave benefits included", "adoption-leave benefits", "adoption leave benefits plan", "adoption leave benefits offered", "includes adoption leave benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free adoption leave benefits", "a adoption leave benefit", "the adoption leave benefit", "(adoption leave benefit)", "adoption leave benefit?", "adoption leave benefit:", "adoption leave benefits program provided", "adoption\u2013leave benefit", "a adoption leave benefits", "the adoption leave benefits", "free adoption leave benefits program", "includes adoption leave benefit program", "free adoption leave benefit program", "adoption leave benefit available", "adoption leave benefits available", "employee adoption leave benefits program", "our adoption leave benefit", "with adoption leave benefit", "adoption leave\u2013benefit", "adoption leave benefit for employees", "adoption leave benefits for employees", "adoption leave benefit for all employees", "adoption leave benefit for staff", "adoption leave benefits for staff", "adoption leave benefit for all staff", "adoption leave benefits for all staff", "adoption\u2014leave benefit", "adoption leave\u2014benefit", "adoption\u2014leave benefits", "adoption leave\u2014benefits", "adoption\u2013leave benefits", "adoption leave\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("adoption leave benefit.").must).toEqual(onlySql);
  expect(post("adoption  leave benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
