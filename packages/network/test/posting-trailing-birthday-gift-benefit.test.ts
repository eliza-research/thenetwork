import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["birthday gift benefit", "birthday gift benefit program", "birthday gift provided benefit", "birthday gift allowance benefit", "birthday gift stipend benefit", "birthday gift coverage benefit", "birthday gift perk benefit program", "birthday gift access benefit program", "birthday gift benefit provided", "employee birthday gift benefit", "birthday gift benefit program provided", "birthday gift benefits", "birthday gift benefit included", "birthday gift benefit package", "includes birthday gift benefit", "free birthday gift benefit", "birthday gift benefit-program", "birthday-gift benefit-program", "birthday gift benefit plan", "birthday gift benefit offered", "birthday gift benefits program", "birthday gift-benefit", "birthday-gift benefit", "birthday-gift-benefit", "birthday gift-benefit program", "birthday gift benefits package", "employee birthday gift benefits", "birthday gift benefits included", "birthday-gift benefits", "birthday gift benefits plan", "birthday gift benefits offered", "includes birthday gift benefits", "free birthday gift benefits", "a birthday gift benefit", "the birthday gift benefit", "(birthday gift benefit)", "birthday gift benefit?", "birthday gift benefit:", "birthday gift benefits program provided", "birthday\u2013gift benefit", "a birthday gift benefits", "the birthday gift benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free birthday gift benefits program", "includes birthday gift benefit program", "free birthday gift benefit program", "birthday gift benefit available", "birthday gift benefits available", "employee birthday gift benefits program", "our birthday gift benefit", "with birthday gift benefit", "birthday gift\u2013benefit", "birthday gift benefit for employees", "birthday gift benefits for employees", "birthday gift benefit for all employees", "birthday gift benefits for all employees", "birthday gift benefit for staff", "birthday gift benefits for staff", "birthday gift benefit for all staff", "birthday gift benefits for all staff", "birthday\u2014gift benefit", "birthday gift\u2014benefit", "birthday\u2014gift benefits", "birthday gift\u2014benefits", "birthday\u2013gift benefits", "birthday gift\u2013benefits", "birthday gift-benefits", "birthday-gift-benefits", "birthday gift-benefits program", "birthday-gift benefits program", "birthday-gift benefit program", "birthday-gift benefit plan", "birthday-gift benefits plan", "birthday gift benefit programs", "birthday gift benefits programs", "birthday gift benefits-program", "birthday\u2013gift benefit program", "birthday\u2014gift benefit program", "a birthday gift benefit program", "the birthday gift benefit program", "a birthday gift benefits program", "birthday\u2013gift\u2013benefit", "birthday\u2013gift\u2013benefits", "birthday\u2014gift\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("birthday gift benefit.").must).toEqual(onlySql);
  expect(post("birthday  gift benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
