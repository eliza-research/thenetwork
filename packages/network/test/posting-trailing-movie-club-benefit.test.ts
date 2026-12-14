import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["movie club benefit", "movie club benefit program", "movie club provided benefit", "movie club allowance benefit", "movie club stipend benefit", "movie club coverage benefit", "movie club perk benefit program", "movie club access benefit program", "movie club benefit provided", "employee movie club benefit", "movie club benefit program provided", "movie club benefits", "movie club benefit included", "movie club benefit package", "includes movie club benefit", "free movie club benefit", "movie club benefit-program", "movie-club benefit-program", "movie club benefit plan", "movie club benefit offered", "movie club benefits program", "movie club-benefit", "movie-club benefit", "movie-club-benefit", "movie club-benefit program", "movie club benefits package", "employee movie club benefits", "movie club benefits included", "movie-club benefits", "movie club benefits plan", "movie club benefits offered", "includes movie club benefits", "free movie club benefits", "a movie club benefit", "the movie club benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(movie club benefit)", "movie club benefit?", "movie club benefit:", "movie club benefits program provided", "movie\u2013club benefit", "a movie club benefits", "the movie club benefits", "free movie club benefits program", "includes movie club benefit program", "free movie club benefit program", "movie club benefit available", "movie club benefits available", "employee movie club benefits program", "our movie club benefit", "with movie club benefit", "movie club\u2013benefit", "movie club benefit for employees", "movie club benefits for employees", "movie club benefit for all employees", "movie club benefits for all employees", "movie club benefit for staff", "movie club benefits for staff", "movie club benefit for all staff", "movie club benefits for all staff", "movie\u2014club benefit", "movie club\u2014benefit", "movie\u2014club benefits", "movie club\u2014benefits", "movie\u2013club benefits", "movie club\u2013benefits", "movie club-benefits", "movie-club-benefits", "movie club-benefits program", "movie-club benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("movie club benefit.").must).toEqual(onlySql);
  expect(post("movie  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
