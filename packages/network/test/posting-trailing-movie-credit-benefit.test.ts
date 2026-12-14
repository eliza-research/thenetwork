import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["movie credit benefit", "movie credit benefit program", "movie credit provided benefit", "movie credit allowance benefit", "movie credit stipend benefit", "movie credit coverage benefit", "movie credit perk benefit program", "movie credit access benefit program", "movie credit benefit provided", "employee movie credit benefit", "movie credit benefit program provided", "movie credit benefits", "movie credit benefit included", "movie credit benefit package", "includes movie credit benefit", "free movie credit benefit", "movie credit benefit-program", "movie-credit benefit-program", "movie credit benefit plan", "movie credit benefit offered", "movie credit benefits program", "movie credit-benefit", "movie-credit benefit", "movie-credit-benefit", "movie credit-benefit program", "movie credit benefits package", "employee movie credit benefits", "movie credit benefits included", "movie-credit benefits", "movie credit benefits plan", "movie credit benefits offered", "includes movie credit benefits", "free movie credit benefits", "a movie credit benefit", "the movie credit benefit", "(movie credit benefit)", "movie credit benefit?", "movie credit benefit:", "movie credit benefits program provided", "movie\u2013credit benefit", "a movie credit benefits", "the movie credit benefits", "free movie credit benefits program", "includes movie credit benefit program", "free movie credit benefit program", "movie credit benefit available", "movie credit benefits available", "employee movie credit benefits program", "our movie credit benefit", "with movie credit benefit", "movie credit\u2013benefit", "movie credit benefit for employees", "movie credit benefits for employees", "movie credit benefit for all employees", "movie credit benefits for all employees", "movie credit benefit for staff", "movie credit benefits for staff", "movie credit benefit for all staff", "movie credit benefits for all staff", "movie\u2014credit benefit", "movie credit\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["movie\u2014credit benefits", "movie credit\u2014benefits", "movie\u2013credit benefits", "movie credit\u2013benefits", "movie credit-benefits", "movie-credit-benefits", "movie credit-benefits program", "movie-credit benefits program", "movie-credit benefit program", "movie-credit benefit plan", "movie-credit benefits plan", "movie credit benefit programs", "movie credit benefits programs", "movie credit benefits-program", "movie\u2013credit benefit program", "movie\u2014credit benefit program", "a movie credit benefit program", "the movie credit benefit program", "a movie credit benefits program", "movie\u2013credit\u2013benefit", "movie\u2013credit\u2013benefits", "movie\u2014credit\u2014benefit", "movie credit benefit for team", "movie credit benefits for team", "movie credit benefit for the team", "movie credit benefits for the team", "including movie credit benefit", "including movie credit benefits", "includes a movie credit benefit", "includes the movie credit benefit", "including a movie credit benefit", "including the movie credit benefit", "your movie credit benefit", "movie credit benefit packages", "movie credit benefit plans", "movie credit benefits packages", "movie credit benefits plans", "movie credit benefit for everyone", "movie credit benefits for everyone", "movie credit benefit for members", "movie credit benefit for workers", "movie\u2014credit\u2014benefits", "movie credit benefit for team members", "movie credit benefits for team members", "movie credit benefit for colleagues", "movie credit benefits for colleagues", "movie credit benefit for teammates", "movie credit benefits for teammates", "movie credit benefits for workers", "movie credit benefit for all workers", "movie credit benefit for personnel", "movie credit benefits for personnel", "movie credit benefits for all workers", "movie credit benefit for all colleagues", "movie credit benefits for all colleagues", "movie credit benefit for all teammates", "movie credit benefits for all teammates", "movie credit benefit for all personnel", "movie credit benefits for all personnel", "movie credit benefits for all members", "movie credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("movie credit benefit.").must).toEqual(onlySql);
  expect(post("movie  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
