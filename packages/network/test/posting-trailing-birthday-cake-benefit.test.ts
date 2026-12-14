import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["birthday cake benefit", "birthday cake benefit program", "birthday cake provided benefit", "birthday cake allowance benefit", "birthday cake stipend benefit", "birthday cake coverage benefit", "birthday cake perk benefit program", "birthday cake access benefit program", "birthday cake benefit provided", "employee birthday cake benefit", "birthday cake benefit program provided", "birthday cake benefits", "birthday cake benefit included", "birthday cake benefit package", "includes birthday cake benefit", "free birthday cake benefit", "birthday cake benefit-program", "birthday-cake benefit-program", "birthday cake benefit plan", "birthday cake benefit offered", "birthday cake benefits program", "birthday cake-benefit", "birthday-cake benefit", "birthday-cake-benefit", "birthday cake-benefit program", "birthday cake benefits package", "employee birthday cake benefits", "birthday cake benefits included", "birthday-cake benefits", "birthday cake benefits plan", "birthday cake benefits offered", "includes birthday cake benefits", "free birthday cake benefits", "a birthday cake benefit", "the birthday cake benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(birthday cake benefit)", "birthday cake benefit?", "birthday cake benefit:", "birthday cake benefits program provided", "birthday\u2013cake benefit", "a birthday cake benefits", "the birthday cake benefits", "free birthday cake benefits program", "includes birthday cake benefit program", "free birthday cake benefit program", "birthday cake benefit available", "birthday cake benefits available", "employee birthday cake benefits program", "our birthday cake benefit", "with birthday cake benefit", "birthday cake\u2013benefit", "birthday cake benefit for employees", "birthday cake benefits for employees", "birthday cake benefit for all employees", "birthday cake benefits for all employees", "birthday cake benefit for staff", "birthday cake benefits for staff", "birthday cake benefit for all staff", "birthday cake benefits for all staff", "birthday\u2014cake benefit", "birthday cake\u2014benefit", "birthday\u2014cake benefits", "birthday cake\u2014benefits", "birthday\u2013cake benefits", "birthday cake\u2013benefits", "birthday cake-benefits", "birthday-cake-benefits", "birthday cake-benefits program", "birthday-cake benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("birthday cake benefit.").must).toEqual(onlySql);
  expect(post("birthday  cake benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
