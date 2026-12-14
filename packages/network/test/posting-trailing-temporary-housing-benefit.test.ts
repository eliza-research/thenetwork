import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["temporary housing benefit", "temporary housing benefit program", "temporary housing provided benefit", "temporary housing allowance benefit", "temporary housing stipend benefit", "temporary housing coverage benefit", "temporary housing perk benefit program", "temporary housing access benefit program", "temporary housing benefit provided", "employee temporary housing benefit", "temporary housing benefits", "temporary housing benefit included", "temporary housing benefit package", "includes temporary housing benefit", "free temporary housing benefit", "temporary housing benefit-program", "temporary-housing benefit-program", "temporary housing benefit plan", "temporary housing benefit offered", "temporary housing benefits program", "temporary housing-benefit", "temporary-housing benefit", "temporary-housing-benefit", "temporary housing-benefit program", "temporary housing benefits package", "employee temporary housing benefits", "temporary housing benefits included", "temporary-housing benefits", "temporary housing benefits plan", "temporary housing benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes temporary housing benefits", "free temporary housing benefits", "a temporary housing benefit", "the temporary housing benefit", "(temporary housing benefit)", "temporary housing benefit?", "temporary housing benefit:", "temporary\u2013housing benefit", "a temporary housing benefits", "the temporary housing benefits", "free temporary housing benefits program", "free temporary housing benefit program", "temporary housing benefit available", "temporary housing benefits available", "our temporary housing benefit", "with temporary housing benefit", "temporary housing\u2013benefit", "temporary housing benefit for employees", "temporary housing benefits for employees", "temporary housing benefit for staff", "temporary housing benefits for staff", "temporary housing benefit for all staff", "temporary housing benefits for all staff", "temporary\u2014housing benefit", "temporary housing\u2014benefit", "temporary\u2014housing benefits", "temporary housing\u2014benefits", "temporary\u2013housing benefits", "temporary housing\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("temporary housing benefit.").must).toEqual(onlySql);
  expect(post("temporary  housing benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
