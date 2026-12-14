import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["field access benefit", "field access benefit program", "field access provided benefit", "field access allowance benefit", "field access stipend benefit", "field access coverage benefit", "field access perk benefit program", "field access access benefit program", "field access benefit provided", "employee field access benefit", "field access benefit program provided", "field access benefits", "field access benefit included", "field access benefit package", "includes field access benefit", "free field access benefit", "field access benefit-program", "field-access benefit-program", "field access benefit plan", "field access benefit offered", "field access benefits program", "field access-benefit", "field-access benefit", "field-access-benefit", "field access-benefit program", "field access benefits package", "employee field access benefits", "field access benefits included", "field-access benefits", "field access benefits plan", "field access benefits offered", "includes field access benefits", "free field access benefits", "a field access benefit", "the field access benefit", "(field access benefit)", "field access benefit?", "field access benefit:", "field access benefits program provided", "field\u2013access benefit", "a field access benefits", "the field access benefits", "free field access benefits program", "includes field access benefit program", "including field access benefit", "including field access benefits", "includes a field access benefit", "includes the field access benefit", "including a field access benefit", "including the field access benefit", "your field access benefit", "field access benefit packages", "field access benefit plans", "field access benefits packages", "field access benefits plans", "field access benefit for everyone", "field access benefits for everyone", "field access benefit for members", "field access benefit for workers", "field\u2014access\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free field access benefit program", "field access benefit available", "field access benefits available", "employee field access benefits program", "our field access benefit", "with field access benefit", "field access\u2013benefit", "field access benefit for employees", "field access benefits for employees", "field access benefit for all employees", "field access benefits for all employees", "field access benefit for staff", "field access benefits for staff", "field access benefit for all staff", "field access benefits for all staff", "field\u2014access benefit", "field access\u2014benefit", "field\u2014access benefits", "field access\u2014benefits", "field\u2013access benefits", "field access\u2013benefits", "field access-benefits", "field-access-benefits", "field access-benefits program", "field-access benefits program", "field-access benefit program", "field-access benefit plan", "field-access benefits plan", "field access benefit programs", "field access benefits programs", "field access benefits-program", "field\u2013access benefit program", "field\u2014access benefit program", "a field access benefit program", "the field access benefit program", "a field access benefits program", "field\u2013access\u2013benefit", "field\u2013access\u2013benefits", "field\u2014access\u2014benefit", "field access benefit for team", "field access benefits for team", "field access benefit for the team", "field access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("field access benefit.").must).toEqual(onlySql);
  expect(post("field  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
