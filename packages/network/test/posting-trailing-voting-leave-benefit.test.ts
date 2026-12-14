import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["voting leave benefit", "voting leave benefit program", "voting leave provided benefit", "voting leave allowance benefit", "voting leave stipend benefit", "voting leave coverage benefit", "voting leave perk benefit program", "voting leave access benefit program", "voting leave benefit provided", "employee voting leave benefit", "voting leave benefit program provided", "voting leave benefits", "voting leave benefit included", "voting leave benefit package", "includes voting leave benefit", "free voting leave benefit", "voting leave benefit-program", "voting-leave benefit-program", "voting leave benefit plan", "voting leave benefit offered", "voting leave benefits program", "voting leave-benefit", "voting-leave benefit", "voting-leave-benefit", "voting leave-benefit program", "voting leave benefits package", "employee voting leave benefits", "voting leave benefits included", "voting-leave benefits", "voting leave benefits plan", "voting leave benefits offered", "includes voting leave benefits", "free voting leave benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a voting leave benefit", "the voting leave benefit", "(voting leave benefit)", "voting leave benefit?", "voting leave benefit:", "voting leave benefits program provided", "voting\u2013leave benefit", "a voting leave benefits", "the voting leave benefits", "free voting leave benefits program", "includes voting leave benefit program", "free voting leave benefit program", "voting leave benefit available", "voting leave benefits available", "employee voting leave benefits program", "our voting leave benefit", "with voting leave benefit", "voting leave\u2013benefit", "voting leave benefit for employees", "voting leave benefits for employees", "voting leave benefit for all employees", "voting leave benefits for all employees", "voting leave benefit for staff", "voting leave benefits for staff", "voting leave benefit for all staff", "voting leave benefits for all staff", "voting\u2014leave benefit", "voting leave\u2014benefit", "voting\u2014leave benefits", "voting leave\u2014benefits", "voting\u2013leave benefits", "voting leave\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("voting leave benefit.").must).toEqual(onlySql);
  expect(post("voting  leave benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
