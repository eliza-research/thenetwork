import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["winter party benefit", "winter party benefit program", "winter party provided benefit", "winter party allowance benefit", "winter party stipend benefit", "winter party coverage benefit", "winter party perk benefit program", "winter party access benefit program", "winter party benefit provided", "employee winter party benefit", "winter party benefit program provided", "winter party benefits", "winter party benefit included", "winter party benefit package", "includes winter party benefit", "free winter party benefit", "winter party benefit-program", "winter-party benefit-program", "winter party benefit plan", "winter party benefit offered", "winter party benefits program", "winter party-benefit", "winter-party benefit", "winter-party-benefit", "winter party-benefit program", "winter party benefits package", "employee winter party benefits", "winter party benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["winter-party benefits", "winter party benefits plan", "winter party benefits offered", "includes winter party benefits", "free winter party benefits", "a winter party benefit", "the winter party benefit", "(winter party benefit)", "winter party benefit?", "winter party benefit:", "winter party benefits program provided", "winter\u2013party benefit", "a winter party benefits", "the winter party benefits", "free winter party benefits program", "includes winter party benefit program", "free winter party benefit program", "winter party benefit available", "winter party benefits available", "employee winter party benefits program", "our winter party benefit", "with winter party benefit", "winter party\u2013benefit", "winter party benefit for employees", "winter party benefits for employees", "winter party benefit for all employees", "winter party benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("winter party benefit.").must).toEqual(onlySql);
  expect(post("winter  party benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
