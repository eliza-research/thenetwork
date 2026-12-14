import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["art studio benefit", "art studio benefit program", "art studio provided benefit", "art studio allowance benefit", "art studio stipend benefit", "art studio coverage benefit", "art studio perk benefit program", "art studio access benefit program", "art studio benefit provided", "employee art studio benefit", "art studio benefit program provided", "art studio benefits", "art studio benefit included", "art studio benefit package", "includes art studio benefit", "free art studio benefit", "art studio benefit-program", "art-studio benefit-program", "art studio benefit plan", "art studio benefit offered", "art studio benefits program", "art studio-benefit", "art-studio benefit", "art-studio-benefit", "art studio-benefit program", "art studio benefits package", "employee art studio benefits", "art studio benefits included", "art-studio benefits", "art studio benefits plan", "art studio benefits offered", "includes art studio benefits", "free art studio benefits", "a art studio benefit", "the art studio benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(art studio benefit)", "art studio benefit?", "art studio benefit:", "art studio benefits program provided", "art\u2013studio benefit", "a art studio benefits", "the art studio benefits", "free art studio benefits program", "includes art studio benefit program", "free art studio benefit program", "art studio benefit available", "art studio benefits available", "employee art studio benefits program", "our art studio benefit", "with art studio benefit", "art studio\u2013benefit", "art studio benefit for employees", "art studio benefits for employees", "art studio benefit for all employees", "art studio benefits for all employees", "art studio benefit for staff", "art studio benefits for staff", "art studio benefit for all staff", "art studio benefits for all staff", "art\u2014studio benefit", "art studio\u2014benefit", "art\u2014studio benefits", "art studio\u2014benefits", "art\u2013studio benefits", "art studio\u2013benefits", "art studio-benefits", "art-studio-benefits", "art studio-benefits program", "art-studio benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("art studio benefit.").must).toEqual(onlySql);
  expect(post("art  studio benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
