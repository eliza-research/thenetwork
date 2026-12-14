import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["museum pass benefit", "museum pass benefit program", "museum pass provided benefit", "museum pass allowance benefit", "museum pass stipend benefit", "museum pass coverage benefit", "museum pass perk benefit program", "museum pass access benefit program", "museum pass benefit provided", "employee museum pass benefit", "museum pass benefit program provided", "museum pass benefits", "museum pass benefit included", "museum pass benefit package", "includes museum pass benefit", "free museum pass benefit", "museum pass benefit-program", "museum-pass benefit-program", "museum pass benefit plan", "museum pass benefit offered", "museum pass benefits program", "museum pass-benefit", "museum-pass benefit", "museum-pass-benefit", "museum pass-benefit program", "museum pass benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee museum pass benefits", "museum pass benefits included", "museum-pass benefits", "museum pass benefits plan", "museum pass benefits offered", "includes museum pass benefits", "free museum pass benefits", "a museum pass benefit", "the museum pass benefit", "(museum pass benefit)", "museum pass benefit?", "museum pass benefit:", "museum pass benefits program provided", "museum\u2013pass benefit", "a museum pass benefits", "the museum pass benefits", "free museum pass benefits program", "includes museum pass benefit program", "free museum pass benefit program", "museum pass benefit available", "museum pass benefits available", "employee museum pass benefits program", "our museum pass benefit", "with museum pass benefit", "museum pass\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("museum pass benefit.").must).toEqual(onlySql);
  expect(post("museum  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
