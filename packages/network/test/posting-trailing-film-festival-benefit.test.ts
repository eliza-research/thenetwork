import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["film festival benefit", "film festival benefit program", "film festival provided benefit", "film festival allowance benefit", "film festival stipend benefit", "film festival coverage benefit", "film festival perk benefit program", "film festival access benefit program", "film festival benefit provided", "employee film festival benefit", "film festival benefit program provided", "film festival benefits", "film festival benefit included", "film festival benefit package", "includes film festival benefit", "free film festival benefit", "film festival benefit-program", "film-festival benefit-program", "film festival benefit plan", "film festival benefit offered", "film festival benefits program", "film festival-benefit", "film-festival benefit", "film-festival-benefit", "film festival-benefit program", "film festival benefits package", "employee film festival benefits", "film festival benefits included", "film-festival benefits", "film festival benefits plan", "film festival benefits offered", "includes film festival benefits", "free film festival benefits", "a film festival benefit", "the film festival benefit", "(film festival benefit)", "film festival benefit?", "film festival benefit:", "film festival benefits program provided", "film\u2013festival benefit", "a film festival benefits", "the film festival benefits", "free film festival benefits program", "includes film festival benefit program", "free film festival benefit program", "film festival benefit available", "film festival benefits available", "employee film festival benefits program", "our film festival benefit", "with film festival benefit", "film festival\u2013benefit", "film festival benefit for employees", "film festival benefits for employees", "film festival benefit for all employees", "film festival benefits for all employees", "film festival benefit for staff", "film festival benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["film festival benefit for all staff", "film festival benefits for all staff", "film\u2014festival benefit", "film festival\u2014benefit", "film\u2014festival benefits", "film festival\u2014benefits", "film\u2013festival benefits", "film festival\u2013benefits", "film festival-benefits", "film-festival-benefits", "film festival-benefits program", "film-festival benefits program", "film-festival benefit program", "film-festival benefit plan", "film-festival benefits plan", "film festival benefit programs", "film festival benefits programs", "film festival benefits-program", "film\u2013festival benefit program", "film\u2014festival benefit program", "a film festival benefit program", "the film festival benefit program", "a film festival benefits program", "film\u2013festival\u2013benefit", "film\u2013festival\u2013benefits", "film\u2014festival\u2014benefit", "film festival benefit for team", "film festival benefits for team", "film festival benefit for the team", "film festival benefits for the team", "including film festival benefit", "including film festival benefits", "includes a film festival benefit", "includes the film festival benefit", "including a film festival benefit", "including the film festival benefit", "your film festival benefit", "film festival benefit packages", "film festival benefit plans", "film festival benefits packages", "film festival benefits plans", "film festival benefit for everyone", "film festival benefits for everyone", "film festival benefit for members", "film festival benefit for workers", "film\u2014festival\u2014benefits", "film festival benefit for team members", "film festival benefits for team members", "film festival benefit for colleagues", "film festival benefits for colleagues", "film festival benefit for teammates", "film festival benefits for teammates", "film festival benefits for workers", "film festival benefit for all workers", "film festival benefit for personnel", "film festival benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("film festival benefit.").must).toEqual(onlySql);
  expect(post("film  festival benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
