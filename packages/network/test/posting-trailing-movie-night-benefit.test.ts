import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["movie night benefit", "movie night benefit program", "movie night provided benefit", "movie night allowance benefit", "movie night stipend benefit", "movie night coverage benefit", "movie night perk benefit program", "movie night access benefit program", "movie night benefit provided", "employee movie night benefit", "movie night benefit program provided", "movie night benefits", "movie night benefit included", "movie night benefit package", "includes movie night benefit", "free movie night benefit", "movie night benefit-program", "movie-night benefit-program", "movie night benefit plan", "movie night benefit offered", "movie night benefits program", "movie night-benefit", "movie-night benefit", "movie-night-benefit", "movie night-benefit program", "movie night benefits package", "employee movie night benefits", "movie night benefits included", "movie-night benefits", "movie night benefits plan", "movie night benefits offered", "includes movie night benefits", "free movie night benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a movie night benefit", "the movie night benefit", "(movie night benefit)", "movie night benefit?", "movie night benefit:", "movie night benefits program provided", "movie\u2013night benefit", "a movie night benefits", "the movie night benefits", "free movie night benefits program", "includes movie night benefit program", "free movie night benefit program", "movie night benefit available", "movie night benefits available", "employee movie night benefits program", "our movie night benefit", "with movie night benefit", "movie night\u2013benefit", "movie night benefit for employees", "movie night benefits for employees", "movie night benefit for all employees", "movie night benefits for all employees", "movie night benefit for staff", "movie night benefits for staff", "movie night benefit for all staff", "movie night benefits for all staff", "movie\u2014night benefit", "movie night\u2014benefit", "movie\u2014night benefits", "movie night\u2014benefits", "movie\u2013night benefits", "movie night\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("movie night benefit.").must).toEqual(onlySql);
  expect(post("movie  night benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
