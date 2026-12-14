import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hybrid work benefit", "hybrid work benefit program", "hybrid work provided benefit", "hybrid work allowance benefit", "hybrid work stipend benefit", "hybrid work coverage benefit", "hybrid work perk benefit program", "hybrid work access benefit program", "hybrid work benefit provided", "employee hybrid work benefit", "hybrid work benefit program provided", "hybrid work benefits", "hybrid work benefit included", "hybrid work benefit package", "includes hybrid work benefit", "free hybrid work benefit", "hybrid work benefit-program", "hybrid-work benefit-program", "hybrid work benefit plan", "hybrid work benefit offered", "hybrid work benefits program", "hybrid work-benefit", "hybrid-work benefit", "hybrid-work-benefit", "hybrid work-benefit program", "hybrid work benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee hybrid work benefits", "hybrid work benefits included", "hybrid-work benefits", "hybrid work benefits plan", "hybrid work benefits offered", "includes hybrid work benefits", "free hybrid work benefits", "a hybrid work benefit", "the hybrid work benefit", "(hybrid work benefit)", "hybrid work benefit?", "hybrid work benefit:", "hybrid work benefits program provided", "hybrid\u2013work benefit", "a hybrid work benefits", "the hybrid work benefits", "free hybrid work benefits program", "includes hybrid work benefit program", "free hybrid work benefit program", "hybrid work benefit available", "hybrid work benefits available", "employee hybrid work benefits program", "our hybrid work benefit", "with hybrid work benefit", "hybrid work\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hybrid work benefit.").must).toEqual(onlySql);
  expect(post("hybrid  work benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
