import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["quiet hours benefit", "quiet hours benefit program", "quiet hours provided benefit", "quiet hours allowance benefit", "quiet hours stipend benefit", "quiet hours coverage benefit", "quiet hours perk benefit program", "quiet hours access benefit program", "quiet hours benefit provided", "employee quiet hours benefit", "quiet hours benefit program provided", "quiet hours benefits", "quiet hours benefit included", "quiet hours benefit package", "includes quiet hours benefit", "free quiet hours benefit", "quiet hours benefit-program", "quiet-hours benefit-program", "quiet hours benefit plan", "quiet hours benefit offered", "quiet hours benefits program", "quiet hours-benefit", "quiet-hours benefit", "quiet-hours-benefit", "quiet hours-benefit program", "quiet hours benefits package", "employee quiet hours benefits", "quiet hours benefits included", "quiet-hours benefits", "quiet hours benefits plan", "quiet hours benefits offered", "includes quiet hours benefits", "free quiet hours benefits", "a quiet hours benefit", "the quiet hours benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(quiet hours benefit)", "quiet hours benefit?", "quiet hours benefit:", "quiet hours benefits program provided", "quiet\u2013hours benefit", "a quiet hours benefits", "the quiet hours benefits", "free quiet hours benefits program", "includes quiet hours benefit program", "free quiet hours benefit program", "quiet hours benefit available", "quiet hours benefits available", "employee quiet hours benefits program", "our quiet hours benefit", "with quiet hours benefit", "quiet hours\u2013benefit", "quiet hours benefit for employees", "quiet hours benefits for employees", "quiet hours benefit for all employees", "quiet hours benefits for all employees", "quiet hours benefit for staff", "quiet hours benefits for staff", "quiet hours benefit for all staff", "quiet hours benefits for all staff", "quiet\u2014hours benefit", "quiet hours\u2014benefit", "quiet\u2014hours benefits", "quiet hours\u2014benefits", "quiet\u2013hours benefits", "quiet hours\u2013benefits", "quiet hours-benefits", "quiet-hours-benefits", "quiet hours-benefits program", "quiet-hours benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("quiet hours benefit.").must).toEqual(onlySql);
  expect(post("quiet  hours benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
