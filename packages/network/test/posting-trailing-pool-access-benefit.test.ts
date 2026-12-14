import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pool access benefit", "pool access benefit program", "pool access provided benefit", "pool access allowance benefit", "pool access stipend benefit", "pool access coverage benefit", "pool access perk benefit program", "pool access access benefit program", "pool access benefit provided", "employee pool access benefit", "pool access benefit program provided", "pool access benefits", "pool access benefit included", "pool access benefit package", "includes pool access benefit", "free pool access benefit", "pool access benefit-program", "pool-access benefit-program", "pool access benefit plan", "pool access benefit offered", "pool access benefits program", "pool access-benefit", "pool-access benefit", "pool-access-benefit", "pool access-benefit program", "pool access benefits package", "employee pool access benefits", "pool access benefits included", "pool-access benefits", "pool access benefits plan", "pool access benefits offered", "includes pool access benefits", "free pool access benefits", "a pool access benefit", "the pool access benefit", "(pool access benefit)", "pool access benefit?", "pool access benefit:", "pool access benefits program provided", "pool\u2013access benefit", "a pool access benefits", "the pool access benefits", "free pool access benefits program", "includes pool access benefit program", "including pool access benefit", "including pool access benefits", "includes a pool access benefit", "includes the pool access benefit", "including a pool access benefit", "including the pool access benefit", "your pool access benefit", "pool access benefit packages", "pool access benefit plans", "pool access benefits packages", "pool access benefits plans", "pool access benefit for everyone", "pool access benefits for everyone", "pool access benefit for members", "pool access benefit for workers", "pool\u2014access\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free pool access benefit program", "pool access benefit available", "pool access benefits available", "employee pool access benefits program", "our pool access benefit", "with pool access benefit", "pool access\u2013benefit", "pool access benefit for employees", "pool access benefits for employees", "pool access benefit for all employees", "pool access benefits for all employees", "pool access benefit for staff", "pool access benefits for staff", "pool access benefit for all staff", "pool access benefits for all staff", "pool\u2014access benefit", "pool access\u2014benefit", "pool\u2014access benefits", "pool access\u2014benefits", "pool\u2013access benefits", "pool access\u2013benefits", "pool access-benefits", "pool-access-benefits", "pool access-benefits program", "pool-access benefits program", "pool-access benefit program", "pool-access benefit plan", "pool-access benefits plan", "pool access benefit programs", "pool access benefits programs", "pool access benefits-program", "pool\u2013access benefit program", "pool\u2014access benefit program", "a pool access benefit program", "the pool access benefit program", "a pool access benefits program", "pool\u2013access\u2013benefit", "pool\u2013access\u2013benefits", "pool\u2014access\u2014benefit", "pool access benefit for team", "pool access benefits for team", "pool access benefit for the team", "pool access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pool access benefit.").must).toEqual(onlySql);
  expect(post("pool  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
