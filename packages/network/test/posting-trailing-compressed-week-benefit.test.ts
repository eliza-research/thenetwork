import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["compressed week benefit", "compressed week benefit program", "compressed week provided benefit", "compressed week allowance benefit", "compressed week stipend benefit", "compressed week coverage benefit", "compressed week perk benefit program", "compressed week access benefit program", "compressed week benefit provided", "employee compressed week benefit", "compressed week benefit program provided", "compressed week benefits", "compressed week benefit included", "compressed week benefit package", "includes compressed week benefit", "free compressed week benefit", "compressed week benefit-program", "compressed-week benefit-program", "compressed week benefit plan", "compressed week benefit offered", "compressed week benefits program", "compressed week-benefit", "compressed-week benefit", "compressed-week-benefit", "compressed week-benefit program", "compressed week benefits package", "employee compressed week benefits", "compressed week benefits included", "compressed-week benefits", "compressed week benefits plan", "compressed week benefits offered", "includes compressed week benefits", "free compressed week benefits", "a compressed week benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the compressed week benefit", "(compressed week benefit)", "compressed week benefit?", "compressed week benefit:", "compressed\u2013week benefit", "a compressed week benefits", "the compressed week benefits", "free compressed week benefits program", "includes compressed week benefit program", "free compressed week benefit program", "compressed week benefit available", "compressed week benefits available", "our compressed week benefit", "with compressed week benefit", "compressed week\u2013benefit", "compressed week benefit for employees", "compressed week benefits for employees", "compressed week benefit for staff", "compressed week benefits for staff", "compressed week benefit for all staff", "compressed week benefits for all staff", "compressed\u2014week benefit", "compressed week\u2014benefit", "compressed\u2014week benefits", "compressed week\u2014benefits", "compressed\u2013week benefits", "compressed week\u2013benefits", "compressed week-benefits", "compressed-week-benefits", "compressed week-benefits program", "compressed-week benefits program", "compressed week benefit for all employees", "compressed week benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("compressed week benefit.").must).toEqual(onlySql);
  expect(post("compressed  week benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
