import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["flexible hours benefit", "flexible hours benefit program", "flexible hours provided benefit", "flexible hours allowance benefit", "flexible hours stipend benefit", "flexible hours coverage benefit", "flexible hours perk benefit program", "flexible hours access benefit program", "flexible hours benefit provided", "employee flexible hours benefit", "flexible hours benefit program provided", "flexible hours benefits", "flexible hours benefit included", "flexible hours benefit package", "includes flexible hours benefit", "free flexible hours benefit", "flexible hours benefit-program", "flexible-hours benefit-program", "flexible hours benefit plan", "flexible hours benefit offered", "flexible hours benefits program", "flexible hours-benefit", "flexible-hours benefit", "flexible-hours-benefit", "flexible hours-benefit program", "flexible hours benefits package", "employee flexible hours benefits", "flexible hours benefits included", "flexible-hours benefits", "flexible hours benefits plan", "flexible hours benefits offered", "includes flexible hours benefits", "free flexible hours benefits", "a flexible hours benefit", "the flexible hours benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(flexible hours benefit)", "flexible hours benefit?", "flexible hours benefit:", "flexible hours benefits program provided", "flexible\u2013hours benefit", "a flexible hours benefits", "the flexible hours benefits", "free flexible hours benefits program", "includes flexible hours benefit program", "free flexible hours benefit program", "flexible hours benefit available", "flexible hours benefits available", "employee flexible hours benefits program", "our flexible hours benefit", "with flexible hours benefit", "flexible hours\u2013benefit", "flexible hours benefit for employees", "flexible hours benefits for employees", "flexible hours benefit for all employees", "flexible hours benefit for staff", "flexible hours benefits for staff", "flexible hours benefit for all staff", "flexible hours benefits for all staff", "flexible\u2014hours benefit", "flexible hours\u2014benefit", "flexible\u2014hours benefits", "flexible hours\u2014benefits", "flexible\u2013hours benefits", "flexible hours\u2013benefits", "flexible hours-benefits", "flexible-hours-benefits", "flexible hours-benefits program", "flexible-hours benefits program", "flexible hours benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("flexible hours benefit.").must).toEqual(onlySql);
  expect(post("flexible  hours benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
