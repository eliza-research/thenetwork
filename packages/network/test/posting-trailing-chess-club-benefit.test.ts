import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["chess club benefit", "chess club benefit program", "chess club provided benefit", "chess club allowance benefit", "chess club stipend benefit", "chess club coverage benefit", "chess club perk benefit program", "chess club access benefit program", "chess club benefit provided", "employee chess club benefit", "chess club benefit program provided", "chess club benefits", "chess club benefit included", "chess club benefit package", "includes chess club benefit", "free chess club benefit", "chess club benefit-program", "chess-club benefit-program", "chess club benefit plan", "chess club benefit offered", "chess club benefits program", "chess club-benefit", "chess-club benefit", "chess-club-benefit", "chess club-benefit program", "chess club benefits package", "employee chess club benefits", "chess club benefits included", "chess-club benefits", "chess club benefits plan", "chess club benefits offered", "includes chess club benefits", "free chess club benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a chess club benefit", "the chess club benefit", "(chess club benefit)", "chess club benefit?", "chess club benefit:", "chess club benefits program provided", "chess\u2013club benefit", "a chess club benefits", "the chess club benefits", "free chess club benefits program", "includes chess club benefit program", "free chess club benefit program", "chess club benefit available", "chess club benefits available", "employee chess club benefits program", "our chess club benefit", "with chess club benefit", "chess club\u2013benefit", "chess club benefit for employees", "chess club benefits for employees", "chess club benefit for all employees", "chess club benefits for all employees", "chess club benefit for staff", "chess club benefits for staff", "chess club benefit for all staff", "chess club benefits for all staff", "chess\u2014club benefit", "chess club\u2014benefit", "chess\u2014club benefits", "chess club\u2014benefits", "chess\u2013club benefits", "chess club\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("chess club benefit.").must).toEqual(onlySql);
  expect(post("chess  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
