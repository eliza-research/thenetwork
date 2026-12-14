import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pool pass benefit", "pool pass benefit program", "pool pass provided benefit", "pool pass allowance benefit", "pool pass stipend benefit", "pool pass coverage benefit", "pool pass perk benefit program", "pool pass access benefit program", "pool pass benefit provided", "employee pool pass benefit", "pool pass benefit program provided", "pool pass benefits", "pool pass benefit included", "pool pass benefit package", "includes pool pass benefit", "free pool pass benefit", "pool pass benefit-program", "pool-pass benefit-program", "pool pass benefit plan", "pool pass benefit offered", "pool pass benefits program", "pool pass-benefit", "pool-pass benefit", "pool-pass-benefit", "pool pass-benefit program", "pool pass benefits package", "employee pool pass benefits", "pool pass benefits included", "pool-pass benefits", "pool pass benefits plan", "pool pass benefits offered", "includes pool pass benefits", "free pool pass benefits", "a pool pass benefit", "the pool pass benefit", "(pool pass benefit)", "pool pass benefit?", "pool pass benefit:", "pool pass benefits program provided", "pool\u2013pass benefit", "a pool pass benefits", "the pool pass benefits", "free pool pass benefits program", "includes pool pass benefit program", "free pool pass benefit program", "pool pass benefit available", "pool pass benefits available", "employee pool pass benefits program", "our pool pass benefit", "with pool pass benefit", "pool pass\u2013benefit", "pool pass benefit for employees", "pool pass benefit for team members", "pool pass benefits for team members", "pool pass benefit for the team members", "pool pass benefits for the team members", "pool pass benefit for all team members", "pool pass benefit for colleagues", "pool pass benefits for colleagues", "pool pass benefit for teammates", "pool pass benefits for teammates", "pool pass benefits for workers", "pool pass benefit for all workers", "pool pass benefit for personnel", "pool pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pool pass benefits for employees", "pool pass benefit for all employees", "pool pass benefits for all employees", "pool pass benefit for staff", "pool pass benefits for staff", "pool pass benefit for all staff", "pool pass benefits for all staff", "pool\u2014pass benefit", "pool pass\u2014benefit", "pool\u2014pass benefits", "pool pass\u2014benefits", "pool\u2013pass benefits", "pool pass\u2013benefits", "pool pass-benefits", "pool-pass-benefits", "pool pass-benefits program", "pool-pass benefits program", "pool-pass benefit program", "pool-pass benefit plan", "pool-pass benefits plan", "pool pass benefit programs", "pool pass benefits programs", "pool pass benefits-program", "pool\u2013pass benefit program", "pool\u2014pass benefit program", "a pool pass benefit program", "the pool pass benefit program", "a pool pass benefits program", "pool\u2013pass\u2013benefit", "pool\u2013pass\u2013benefits", "pool\u2014pass\u2014benefit", "pool pass benefit for team", "pool pass benefits for team", "pool pass benefit for the team", "pool pass benefits for the team", "including pool pass benefit", "including pool pass benefits", "includes a pool pass benefit", "includes the pool pass benefit", "including a pool pass benefit", "including the pool pass benefit", "your pool pass benefit", "pool pass benefit packages", "pool pass benefit plans", "pool pass benefits packages", "pool pass benefits plans", "pool pass benefit for everyone", "pool pass benefits for everyone", "pool pass benefit for members", "pool pass benefit for workers", "pool\u2014pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pool pass benefit.").must).toEqual(onlySql);
  expect(post("pool  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
