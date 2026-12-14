import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pilates studio benefit", "pilates studio benefit program", "pilates studio provided benefit", "pilates studio allowance benefit", "pilates studio stipend benefit", "pilates studio coverage benefit", "pilates studio perk benefit program", "pilates studio access benefit program", "pilates studio benefit provided", "employee pilates studio benefit", "pilates studio benefit program provided", "pilates studio benefits", "pilates studio benefit included", "pilates studio benefit package", "includes pilates studio benefit", "free pilates studio benefit", "pilates studio benefit-program", "pilates-studio benefit-program", "pilates studio benefit plan", "pilates studio benefit offered", "pilates studio benefits program", "pilates studio-benefit", "pilates-studio benefit", "pilates-studio-benefit", "pilates studio-benefit program", "pilates studio benefits package", "employee pilates studio benefits", "pilates studio benefits included", "pilates-studio benefits", "pilates studio benefits plan", "pilates studio benefits offered", "includes pilates studio benefits", "free pilates studio benefits", "a pilates studio benefit", "the pilates studio benefit", "(pilates studio benefit)", "pilates studio benefit?", "pilates studio benefit:", "pilates studio benefits program provided", "pilates\u2013studio benefit", "a pilates studio benefits", "the pilates studio benefits", "free pilates studio benefits program", "includes pilates studio benefit program", "including pilates studio benefit", "including pilates studio benefits", "includes a pilates studio benefit", "includes the pilates studio benefit", "including a pilates studio benefit", "including the pilates studio benefit", "your pilates studio benefit", "pilates studio benefit packages", "pilates studio benefit plans", "pilates studio benefits packages", "pilates studio benefits plans", "pilates studio benefit for everyone", "pilates studio benefits for everyone", "pilates studio benefit for members", "pilates studio benefit for workers", "pilates\u2014studio\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free pilates studio benefit program", "pilates studio benefit available", "pilates studio benefits available", "employee pilates studio benefits program", "our pilates studio benefit", "with pilates studio benefit", "pilates studio\u2013benefit", "pilates studio benefit for employees", "pilates studio benefits for employees", "pilates studio benefit for all employees", "pilates studio benefit for staff", "pilates studio benefits for staff", "pilates studio benefit for all staff", "pilates studio benefits for all staff", "pilates\u2014studio benefit", "pilates studio\u2014benefit", "pilates\u2014studio benefits", "pilates studio\u2014benefits", "pilates\u2013studio benefits", "pilates studio\u2013benefits", "pilates studio-benefits", "pilates-studio-benefits", "pilates studio-benefits program", "pilates-studio benefits program", "pilates studio benefits for all employees", "pilates-studio benefit program", "pilates-studio benefit plan", "pilates-studio benefits plan", "pilates studio benefit programs", "pilates studio benefits programs", "pilates studio benefits-program", "pilates\u2013studio benefit program", "pilates\u2014studio benefit program", "a pilates studio benefit program", "the pilates studio benefit program", "a pilates studio benefits program", "pilates\u2013studio\u2013benefit", "pilates\u2013studio\u2013benefits", "pilates\u2014studio\u2014benefit", "pilates studio benefit for team", "pilates studio benefits for team", "pilates studio benefit for the team", "pilates studio benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pilates studio benefit.").must).toEqual(onlySql);
  expect(post("pilates  studio benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
