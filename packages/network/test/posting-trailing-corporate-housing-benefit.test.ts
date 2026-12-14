import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["corporate housing benefit", "corporate housing benefit program", "corporate housing provided benefit", "corporate housing allowance benefit", "corporate housing stipend benefit", "corporate housing coverage benefit", "corporate housing perk benefit program", "corporate housing access benefit program", "corporate housing benefit provided", "employee corporate housing benefit", "corporate housing benefits", "corporate housing benefit included", "corporate housing benefit package", "includes corporate housing benefit", "free corporate housing benefit", "corporate housing benefit-program", "corporate-housing benefit-program", "corporate housing benefit plan", "corporate housing benefit offered", "corporate housing benefits program", "corporate housing-benefit", "corporate-housing benefit", "corporate-housing-benefit", "corporate housing-benefit program", "corporate housing benefits package", "employee corporate housing benefits", "corporate housing benefits included", "corporate-housing benefits", "corporate housing benefits plan", "corporate housing benefits offered", "includes corporate housing benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free corporate housing benefits", "a corporate housing benefit", "the corporate housing benefit", "(corporate housing benefit)", "corporate housing benefit?", "corporate housing benefit:", "corporate\u2013housing benefit", "a corporate housing benefits", "the corporate housing benefits", "free corporate housing benefits program", "free corporate housing benefit program", "corporate housing benefit available", "corporate housing benefits available", "our corporate housing benefit", "with corporate housing benefit", "corporate housing\u2013benefit", "corporate housing benefit for employees", "corporate housing benefits for employees", "corporate housing benefit for staff", "corporate housing benefits for staff", "corporate housing benefit for all staff", "corporate housing benefits for all staff", "corporate\u2014housing benefit", "corporate housing\u2014benefit", "corporate\u2014housing benefits", "corporate housing\u2014benefits", "corporate\u2013housing benefits", "corporate housing\u2013benefits", "corporate housing-benefits", "corporate-housing-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("corporate housing benefit.").must).toEqual(onlySql);
  expect(post("corporate  housing benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
