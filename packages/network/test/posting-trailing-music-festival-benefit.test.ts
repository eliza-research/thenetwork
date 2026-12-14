import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["music festival benefit", "music festival benefit program", "music festival provided benefit", "music festival allowance benefit", "music festival stipend benefit", "music festival coverage benefit", "music festival perk benefit program", "music festival access benefit program", "music festival benefit provided", "employee music festival benefit", "music festival benefit program provided", "music festival benefits", "music festival benefit included", "music festival benefit package", "includes music festival benefit", "free music festival benefit", "music festival benefit-program", "music-festival benefit-program", "music festival benefit plan", "music festival benefit offered", "music festival benefits program", "music festival-benefit", "music-festival benefit", "music-festival-benefit", "music festival-benefit program", "music festival benefits package", "employee music festival benefits", "music festival benefits included", "music-festival benefits", "music festival benefits plan", "music festival benefits offered", "includes music festival benefits", "free music festival benefits", "a music festival benefit", "the music festival benefit", "(music festival benefit)", "music festival benefit?", "music festival benefit:", "music festival benefits program provided", "music\u2013festival benefit", "a music festival benefits", "the music festival benefits", "free music festival benefits program", "includes music festival benefit program", "free music festival benefit program", "music festival benefit available", "music festival benefits available", "employee music festival benefits program", "our music festival benefit", "with music festival benefit", "music festival\u2013benefit", "music festival benefit for employees", "music festival benefits for employees", "music festival benefit for all employees", "music festival benefit for staff", "music festival benefits for staff", "music festival benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["music festival benefits for all staff", "music\u2014festival benefit", "music festival\u2014benefit", "music\u2014festival benefits", "music festival\u2014benefits", "music\u2013festival benefits", "music festival\u2013benefits", "music festival-benefits", "music-festival-benefits", "music festival-benefits program", "music-festival benefits program", "music festival benefits for all employees", "music-festival benefit program", "music-festival benefit plan", "music-festival benefits plan", "music festival benefit programs", "music festival benefits programs", "music festival benefits-program", "music\u2013festival benefit program", "music\u2014festival benefit program", "a music festival benefit program", "the music festival benefit program", "a music festival benefits program", "music\u2013festival\u2013benefit", "music\u2013festival\u2013benefits", "music\u2014festival\u2014benefit", "music festival benefit for team", "music festival benefits for team", "music festival benefit for the team", "music festival benefits for the team", "including music festival benefit", "including music festival benefits", "includes a music festival benefit", "includes the music festival benefit", "including a music festival benefit", "including the music festival benefit", "your music festival benefit", "music festival benefit packages", "music festival benefit plans", "music festival benefits packages", "music festival benefits plans", "music festival benefit for everyone", "music festival benefits for everyone", "music festival benefit for members", "music festival benefit for workers", "music\u2014festival\u2014benefits", "music festival benefit for team members", "music festival benefits for team members", "music festival benefit for colleagues", "music festival benefits for colleagues", "music festival benefit for teammates", "music festival benefits for teammates", "music festival benefits for workers", "music festival benefit for all workers", "music festival benefit for personnel", "music festival benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("music festival benefit.").must).toEqual(onlySql);
  expect(post("music  festival benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
