import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["matching gifts benefit", "matching gifts benefit program", "matching gifts provided benefit", "matching gifts allowance benefit", "matching gifts stipend benefit", "matching gifts coverage benefit", "matching gifts perk benefit program", "matching gifts access benefit program", "matching gifts benefit provided", "employee matching gifts benefit", "matching gifts benefit program provided", "matching gifts benefits", "matching gifts benefit included", "matching gifts benefit package", "includes matching gifts benefit", "free matching gifts benefit", "matching gifts benefit-program", "matching-gifts benefit-program", "matching gifts benefit plan", "matching gifts benefit offered", "matching gifts benefits program", "matching gifts-benefit", "matching-gifts benefit", "matching-gifts-benefit", "matching gifts-benefit program", "matching gifts benefits package", "employee matching gifts benefits", "matching gifts benefits included", "matching-gifts benefits", "matching gifts benefits plan", "matching gifts benefits offered", "includes matching gifts benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free matching gifts benefits", "a matching gifts benefit", "the matching gifts benefit", "(matching gifts benefit)", "matching gifts benefit?", "matching gifts benefit:", "matching gifts benefits program provided", "matching\u2013gifts benefit", "a matching gifts benefits", "the matching gifts benefits", "free matching gifts benefits program", "includes matching gifts benefit program", "free matching gifts benefit program", "matching gifts benefit available", "matching gifts benefits available", "employee matching gifts benefits program", "our matching gifts benefit", "with matching gifts benefit", "matching gifts\u2013benefit", "matching gifts benefit for employees", "matching gifts benefits for employees", "matching gifts benefit for all employees", "matching gifts benefit for staff", "matching gifts benefits for staff", "matching gifts benefit for all staff", "matching gifts benefits for all staff", "matching\u2014gifts benefit", "matching gifts\u2014benefit", "matching\u2014gifts benefits", "matching gifts\u2014benefits", "matching\u2013gifts benefits", "matching gifts\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("matching gifts benefit.").must).toEqual(onlySql);
  expect(post("matching  gifts benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
