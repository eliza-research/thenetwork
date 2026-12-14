import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["game night benefit", "game night benefit program", "game night provided benefit", "game night allowance benefit", "game night stipend benefit", "game night coverage benefit", "game night perk benefit program", "game night access benefit program", "game night benefit provided", "employee game night benefit", "game night benefit program provided", "game night benefits", "game night benefit included", "game night benefit package", "includes game night benefit", "free game night benefit", "game night benefit-program", "game-night benefit-program", "game night benefit plan", "game night benefit offered", "game night benefits program", "game night-benefit", "game-night benefit", "game-night-benefit", "game night-benefit program", "game night benefits package", "employee game night benefits", "game night benefits included", "game-night benefits", "game night benefits plan", "game night benefits offered", "includes game night benefits", "free game night benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a game night benefit", "the game night benefit", "(game night benefit)", "game night benefit?", "game night benefit:", "game night benefits program provided", "game\u2013night benefit", "a game night benefits", "the game night benefits", "free game night benefits program", "includes game night benefit program", "free game night benefit program", "game night benefit available", "game night benefits available", "employee game night benefits program", "our game night benefit", "with game night benefit", "game night\u2013benefit", "game night benefit for employees", "game night benefits for employees", "game night benefit for all employees", "game night benefits for all employees", "game night benefit for staff", "game night benefits for staff", "game night benefit for all staff", "game night benefits for all staff", "game\u2014night benefit", "game night\u2014benefit", "game\u2014night benefits", "game night\u2014benefits", "game\u2013night benefits", "game night\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("game night benefit.").must).toEqual(onlySql);
  expect(post("game  night benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
