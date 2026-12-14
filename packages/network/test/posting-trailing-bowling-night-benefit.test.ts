import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bowling night benefit", "bowling night benefit program", "bowling night provided benefit", "bowling night allowance benefit", "bowling night stipend benefit", "bowling night coverage benefit", "bowling night perk benefit program", "bowling night access benefit program", "bowling night benefit provided", "employee bowling night benefit", "bowling night benefit program provided", "bowling night benefits", "bowling night benefit included", "bowling night benefit package", "includes bowling night benefit", "free bowling night benefit", "bowling night benefit-program", "bowling-night benefit-program", "bowling night benefit plan", "bowling night benefit offered", "bowling night benefits program", "bowling night-benefit", "bowling-night benefit", "bowling-night-benefit", "bowling night-benefit program", "bowling night benefits package", "employee bowling night benefits", "bowling night benefits included", "bowling-night benefits", "bowling night benefits plan", "bowling night benefits offered", "includes bowling night benefits", "free bowling night benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a bowling night benefit", "the bowling night benefit", "(bowling night benefit)", "bowling night benefit?", "bowling night benefit:", "bowling night benefits program provided", "bowling\u2013night benefit", "a bowling night benefits", "the bowling night benefits", "free bowling night benefits program", "includes bowling night benefit program", "free bowling night benefit program", "bowling night benefit available", "bowling night benefits available", "employee bowling night benefits program", "our bowling night benefit", "with bowling night benefit", "bowling night\u2013benefit", "bowling night benefit for employees", "bowling night benefits for employees", "bowling night benefit for all employees", "bowling night benefits for all employees", "bowling night benefit for staff", "bowling night benefits for staff", "bowling night benefit for all staff", "bowling night benefits for all staff", "bowling\u2014night benefit", "bowling night\u2014benefit", "bowling\u2014night benefits", "bowling night\u2014benefits", "bowling\u2013night benefits", "bowling night\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bowling night benefit.").must).toEqual(onlySql);
  expect(post("bowling  night benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
