import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["movie pass benefit", "movie pass benefit program", "movie pass provided benefit", "movie pass allowance benefit", "movie pass stipend benefit", "movie pass coverage benefit", "movie pass perk benefit program", "movie pass access benefit program", "movie pass benefit provided", "employee movie pass benefit", "movie pass benefit program provided", "movie pass benefits", "movie pass benefit included", "movie pass benefit package", "includes movie pass benefit", "free movie pass benefit", "movie pass benefit-program", "movie-pass benefit-program", "movie pass benefit plan", "movie pass benefit offered", "movie pass benefits program", "movie pass-benefit", "movie-pass benefit", "movie-pass-benefit", "movie pass-benefit program", "movie pass benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee movie pass benefits", "movie pass benefits included", "movie-pass benefits", "movie pass benefits plan", "movie pass benefits offered", "includes movie pass benefits", "free movie pass benefits", "a movie pass benefit", "the movie pass benefit", "(movie pass benefit)", "movie pass benefit?", "movie pass benefit:", "movie pass benefits program provided", "movie\u2013pass benefit", "a movie pass benefits", "the movie pass benefits", "free movie pass benefits program", "includes movie pass benefit program", "free movie pass benefit program", "movie pass benefit available", "movie pass benefits available", "employee movie pass benefits program", "our movie pass benefit", "with movie pass benefit", "movie pass\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("movie pass benefit.").must).toEqual(onlySql);
  expect(post("movie  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
