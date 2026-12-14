import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["summer break benefit", "summer break benefit program", "summer break provided benefit", "summer break allowance benefit", "summer break stipend benefit", "summer break coverage benefit", "summer break perk benefit program", "summer break access benefit program", "summer break benefit provided", "employee summer break benefit", "summer break benefit program provided", "summer break benefits", "summer break benefit included", "summer break benefit package", "includes summer break benefit", "free summer break benefit", "summer break benefit-program", "summer-break benefit-program", "summer break benefit plan", "summer break benefit offered", "summer break benefits program", "summer break-benefit", "summer-break benefit", "summer-break-benefit", "summer break-benefit program", "summer break benefits package", "employee summer break benefits", "summer break benefits included", "summer-break benefits", "summer break benefits plan", "summer break benefits offered", "includes summer break benefits", "free summer break benefits", "a summer break benefit", "the summer break benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(summer break benefit)", "summer break benefit?", "summer break benefit:", "summer break benefits program provided", "summer\u2013break benefit", "a summer break benefits", "the summer break benefits", "free summer break benefits program", "includes summer break benefit program", "free summer break benefit program", "summer break benefit available", "summer break benefits available", "employee summer break benefits program", "our summer break benefit", "with summer break benefit", "summer break\u2013benefit", "summer break benefit for employees", "summer break benefits for employees", "summer break benefit for all employees", "summer break benefits for all employees", "summer break benefit for staff", "summer break benefits for staff", "summer break benefit for all staff", "summer break benefits for all staff", "summer\u2014break benefit", "summer break\u2014benefit", "summer\u2014break benefits", "summer break\u2014benefits", "summer\u2013break benefits", "summer break\u2013benefits", "summer break-benefits", "summer-break-benefits", "summer break-benefits program", "summer-break benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("summer break benefit.").must).toEqual(onlySql);
  expect(post("summer  break benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
