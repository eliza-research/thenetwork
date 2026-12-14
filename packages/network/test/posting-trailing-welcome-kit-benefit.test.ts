import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["welcome kit benefit", "welcome kit benefit program", "welcome kit provided benefit", "welcome kit allowance benefit", "welcome kit stipend benefit", "welcome kit coverage benefit", "welcome kit perk benefit program", "welcome kit access benefit program", "welcome kit benefit provided", "employee welcome kit benefit", "welcome kit benefit program provided", "welcome kit benefits", "welcome kit benefit included", "welcome kit benefit package", "includes welcome kit benefit", "free welcome kit benefit", "welcome kit benefit-program", "welcome-kit benefit-program", "welcome kit benefit plan", "welcome kit benefit offered", "welcome kit benefits program", "welcome kit-benefit", "welcome-kit benefit", "welcome-kit-benefit", "welcome kit-benefit program", "welcome kit benefits package", "employee welcome kit benefits", "welcome kit benefits included", "welcome-kit benefits", "welcome kit benefits plan", "welcome kit benefits offered", "includes welcome kit benefits", "free welcome kit benefits", "a welcome kit benefit", "the welcome kit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(welcome kit benefit)", "welcome kit benefit?", "welcome kit benefit:", "welcome kit benefits program provided", "welcome\u2013kit benefit", "a welcome kit benefits", "the welcome kit benefits", "free welcome kit benefits program", "includes welcome kit benefit program", "free welcome kit benefit program", "welcome kit benefit available", "welcome kit benefits available", "employee welcome kit benefits program", "our welcome kit benefit", "with welcome kit benefit", "welcome kit\u2013benefit", "welcome kit benefit for employees", "welcome kit benefits for employees", "welcome kit benefit for all employees", "welcome kit benefits for all employees", "welcome kit benefit for staff", "welcome kit benefits for staff", "welcome kit benefit for all staff", "welcome kit benefits for all staff", "welcome\u2014kit benefit", "welcome kit\u2014benefit", "welcome\u2014kit benefits", "welcome kit\u2014benefits", "welcome\u2013kit benefits", "welcome kit\u2013benefits", "welcome kit-benefits", "welcome-kit-benefits", "welcome kit-benefits program", "welcome-kit benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("welcome kit benefit.").must).toEqual(onlySql);
  expect(post("welcome  kit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
