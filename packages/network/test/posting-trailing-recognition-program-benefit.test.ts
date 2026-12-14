import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["recognition program benefit", "recognition program benefit program", "recognition program provided benefit", "recognition program allowance benefit", "recognition program stipend benefit", "recognition program coverage benefit", "recognition program perk benefit program", "recognition program benefit provided", "employee recognition program benefit", "recognition program benefits", "recognition program benefit included", "recognition program benefit package", "includes recognition program benefit", "free recognition program benefit", "recognition program benefit-program", "recognition-program benefit-program", "recognition program benefit plan", "recognition program benefit offered", "recognition program benefits program", "recognition program-benefit", "recognition-program benefit", "recognition-program-benefit", "recognition program-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["recognition program benefits package", "employee recognition program benefits", "recognition program benefits included", "recognition-program benefits", "recognition program benefits plan", "recognition program benefits offered", "includes recognition program benefits", "free recognition program benefits", "a recognition program benefit", "the recognition program benefit", "(recognition program benefit)", "recognition program benefit?", "recognition program benefit:", "recognition\u2013program benefit", "a recognition program benefits", "the recognition program benefits", "free recognition program benefit program", "recognition program benefit available", "recognition program benefits available", "our recognition program benefit", "with recognition program benefit", "recognition program\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("recognition program benefit.").must).toEqual(onlySql);
  expect(post("recognition  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
