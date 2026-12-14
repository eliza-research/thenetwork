import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["film club benefit", "film club benefit program", "film club provided benefit", "film club allowance benefit", "film club stipend benefit", "film club coverage benefit", "film club perk benefit program", "film club access benefit program", "film club benefit provided", "employee film club benefit", "film club benefit program provided", "film club benefits", "film club benefit included", "film club benefit package", "includes film club benefit", "free film club benefit", "film club benefit-program", "film-club benefit-program", "film club benefit plan", "film club benefit offered", "film club benefits program", "film club-benefit", "film-club benefit", "film-club-benefit", "film club-benefit program", "film club benefits package", "employee film club benefits", "film club benefits included", "film-club benefits", "film club benefits plan", "film club benefits offered", "includes film club benefits", "free film club benefits", "a film club benefit", "the film club benefit", "(film club benefit)", "film club benefit?", "film club benefit:", "film club benefits program provided", "film\u2013club benefit", "a film club benefits", "the film club benefits", "free film club benefits program", "includes film club benefit program", "free film club benefit program", "film club benefit available", "film club benefits available", "employee film club benefits program", "our film club benefit", "with film club benefit", "film club\u2013benefit", "film club benefit for employees", "film club benefits for employees", "film club benefit for all employees", "film club benefits for all employees", "film club benefit for staff", "film club benefits for staff", "film club benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["film club benefits for all staff", "film\u2014club benefit", "film club\u2014benefit", "film\u2014club benefits", "film club\u2014benefits", "film\u2013club benefits", "film club\u2013benefits", "film club-benefits", "film-club-benefits", "film club-benefits program", "film-club benefits program", "film-club benefit program", "film-club benefit plan", "film-club benefits plan", "film club benefit programs", "film club benefits programs", "film club benefits-program", "film\u2013club benefit program", "film\u2014club benefit program", "a film club benefit program", "the film club benefit program", "a film club benefits program", "film\u2013club\u2013benefit", "film\u2013club\u2013benefits", "film\u2014club\u2014benefit", "film club benefit for team", "film club benefits for team", "film club benefit for the team", "film club benefits for the team", "including film club benefit", "including film club benefits", "includes a film club benefit", "includes the film club benefit", "including a film club benefit", "including the film club benefit", "your film club benefit", "film club benefit packages", "film club benefit plans", "film club benefits packages", "film club benefits plans", "film club benefit for everyone", "film club benefits for everyone", "film club benefit for members", "film club benefit for workers", "film\u2014club\u2014benefits", "film club benefit for team members", "film club benefits for team members", "film club benefit for the team members", "film club benefits for the team members", "film club benefit for all team members", "film club benefit for colleagues", "film club benefits for colleagues", "film club benefit for teammates", "film club benefits for teammates", "film club benefits for workers", "film club benefit for all workers", "film club benefit for personnel", "film club benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("film club benefit.").must).toEqual(onlySql);
  expect(post("film  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
