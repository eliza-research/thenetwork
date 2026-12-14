import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["karaoke night benefit", "karaoke night benefit program", "karaoke night provided benefit", "karaoke night allowance benefit", "karaoke night stipend benefit", "karaoke night coverage benefit", "karaoke night perk benefit program", "karaoke night access benefit program", "karaoke night benefit provided", "employee karaoke night benefit", "karaoke night benefit program provided", "karaoke night benefits", "karaoke night benefit included", "karaoke night benefit package", "includes karaoke night benefit", "free karaoke night benefit", "karaoke night benefit-program", "karaoke-night benefit-program", "karaoke night benefit plan", "karaoke night benefit offered", "karaoke night benefits program", "karaoke night-benefit", "karaoke-night benefit", "karaoke-night-benefit", "karaoke night-benefit program", "karaoke night benefits package", "employee karaoke night benefits", "karaoke night benefits included", "karaoke-night benefits", "karaoke night benefits plan", "karaoke night benefits offered", "includes karaoke night benefits", "free karaoke night benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a karaoke night benefit", "the karaoke night benefit", "(karaoke night benefit)", "karaoke night benefit?", "karaoke night benefit:", "karaoke night benefits program provided", "karaoke\u2013night benefit", "a karaoke night benefits", "the karaoke night benefits", "free karaoke night benefits program", "includes karaoke night benefit program", "free karaoke night benefit program", "karaoke night benefit available", "karaoke night benefits available", "employee karaoke night benefits program", "our karaoke night benefit", "with karaoke night benefit", "karaoke night\u2013benefit", "karaoke night benefit for employees", "karaoke night benefits for employees", "karaoke night benefit for all employees", "karaoke night benefits for all employees", "karaoke night benefit for staff", "karaoke night benefits for staff", "karaoke night benefit for all staff", "karaoke night benefits for all staff", "karaoke\u2014night benefit", "karaoke night\u2014benefit", "karaoke\u2014night benefits", "karaoke night\u2014benefits", "karaoke\u2013night benefits", "karaoke night\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("karaoke night benefit.").must).toEqual(onlySql);
  expect(post("karaoke  night benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
