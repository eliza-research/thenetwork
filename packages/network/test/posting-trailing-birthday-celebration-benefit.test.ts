import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["birthday celebration benefit", "birthday celebration benefit program", "birthday celebration provided benefit", "birthday celebration allowance benefit", "birthday celebration stipend benefit", "birthday celebration coverage benefit", "birthday celebration benefit provided", "employee birthday celebration benefit", "birthday celebration benefits", "birthday celebration benefit included", "birthday celebration benefit package", "includes birthday celebration benefit", "free birthday celebration benefit", "birthday celebration benefit-program", "birthday-celebration benefit-program", "birthday celebration benefit plan", "birthday celebration benefit offered", "birthday celebration benefits program", "birthday celebration-benefit", "birthday-celebration benefit", "birthday-celebration-benefit", "birthday celebration-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["birthday celebration benefits package", "employee birthday celebration benefits", "birthday celebration benefits included", "birthday-celebration benefits", "birthday celebration benefits plan", "birthday celebration benefits offered", "includes birthday celebration benefits", "free birthday celebration benefits", "a birthday celebration benefit", "the birthday celebration benefit", "(birthday celebration benefit)", "birthday celebration benefit?", "birthday celebration benefit:", "birthday\u2013celebration benefit", "a birthday celebration benefits", "the birthday celebration benefits", "birthday celebration benefit available", "birthday celebration benefits available", "our birthday celebration benefit", "with birthday celebration benefit", "birthday celebration\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("birthday celebration benefit.").must).toEqual(onlySql);
  expect(post("birthday  celebration benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
