import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["trail access benefit", "trail access benefit program", "trail access provided benefit", "trail access allowance benefit", "trail access stipend benefit", "trail access coverage benefit", "trail access perk benefit program", "trail access access benefit program", "trail access benefit provided", "employee trail access benefit", "trail access benefit program provided", "trail access benefits", "trail access benefit included", "trail access benefit package", "includes trail access benefit", "free trail access benefit", "trail access benefit-program", "trail-access benefit-program", "trail access benefit plan", "trail access benefit offered", "trail access benefits program", "trail access-benefit", "trail-access benefit", "trail-access-benefit", "trail access-benefit program", "trail access benefits package", "employee trail access benefits", "trail access benefits included", "trail-access benefits", "trail access benefits plan", "trail access benefits offered", "includes trail access benefits", "free trail access benefits", "a trail access benefit", "the trail access benefit", "(trail access benefit)", "trail access benefit?", "trail access benefit:", "trail access benefits program provided", "trail\u2013access benefit", "a trail access benefits", "the trail access benefits", "free trail access benefits program", "includes trail access benefit program", "including trail access benefit", "including trail access benefits", "includes a trail access benefit", "includes the trail access benefit", "including a trail access benefit", "including the trail access benefit", "your trail access benefit", "trail access benefit packages", "trail access benefit plans", "trail access benefits packages", "trail access benefits plans", "trail access benefit for everyone", "trail access benefits for everyone", "trail access benefit for members", "trail access benefit for workers", "trail\u2014access\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free trail access benefit program", "trail access benefit available", "trail access benefits available", "employee trail access benefits program", "our trail access benefit", "with trail access benefit", "trail access\u2013benefit", "trail access benefit for employees", "trail access benefits for employees", "trail access benefit for all employees", "trail access benefits for all employees", "trail access benefit for staff", "trail access benefits for staff", "trail access benefit for all staff", "trail access benefits for all staff", "trail\u2014access benefit", "trail access\u2014benefit", "trail\u2014access benefits", "trail access\u2014benefits", "trail\u2013access benefits", "trail access\u2013benefits", "trail access-benefits", "trail-access-benefits", "trail access-benefits program", "trail-access benefits program", "trail-access benefit program", "trail-access benefit plan", "trail-access benefits plan", "trail access benefit programs", "trail access benefits programs", "trail access benefits-program", "trail\u2013access benefit program", "trail\u2014access benefit program", "a trail access benefit program", "the trail access benefit program", "a trail access benefits program", "trail\u2013access\u2013benefit", "trail\u2013access\u2013benefits", "trail\u2014access\u2014benefit", "trail access benefit for team", "trail access benefits for team", "trail access benefit for the team", "trail access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("trail access benefit.").must).toEqual(onlySql);
  expect(post("trail  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
