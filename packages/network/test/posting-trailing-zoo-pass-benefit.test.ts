import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["zoo pass benefit", "zoo pass benefit program", "zoo pass provided benefit", "zoo pass allowance benefit", "zoo pass stipend benefit", "zoo pass coverage benefit", "zoo pass perk benefit program", "zoo pass access benefit program", "zoo pass benefit provided", "employee zoo pass benefit", "zoo pass benefit program provided", "zoo pass benefits", "zoo pass benefit included", "zoo pass benefit package", "includes zoo pass benefit", "free zoo pass benefit", "zoo pass benefit-program", "zoo-pass benefit-program", "zoo pass benefit plan", "zoo pass benefit offered", "zoo pass benefits program", "zoo pass-benefit", "zoo-pass benefit", "zoo-pass-benefit", "zoo pass-benefit program", "zoo pass benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee zoo pass benefits", "zoo pass benefits included", "zoo-pass benefits", "zoo pass benefits plan", "zoo pass benefits offered", "includes zoo pass benefits", "free zoo pass benefits", "a zoo pass benefit", "the zoo pass benefit", "(zoo pass benefit)", "zoo pass benefit?", "zoo pass benefit:", "zoo pass benefits program provided", "zoo\u2013pass benefit", "a zoo pass benefits", "the zoo pass benefits", "free zoo pass benefits program", "includes zoo pass benefit program", "free zoo pass benefit program", "zoo pass benefit available", "zoo pass benefits available", "employee zoo pass benefits program", "our zoo pass benefit", "with zoo pass benefit", "zoo pass\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("zoo pass benefit.").must).toEqual(onlySql);
  expect(post("zoo  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
