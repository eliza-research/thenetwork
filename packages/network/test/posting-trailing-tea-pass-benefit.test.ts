import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tea pass benefit", "tea pass benefit program", "tea pass provided benefit", "tea pass allowance benefit", "tea pass stipend benefit", "tea pass coverage benefit", "tea pass perk benefit program", "tea pass access benefit program", "tea pass benefit provided", "employee tea pass benefit", "tea pass benefit program provided", "tea pass benefits", "tea pass benefit included", "tea pass benefit package", "includes tea pass benefit", "free tea pass benefit", "tea pass benefit-program", "tea-pass benefit-program", "tea pass benefit plan", "tea pass benefit offered", "tea pass benefits program", "tea pass-benefit", "tea-pass benefit", "tea-pass-benefit", "tea pass-benefit program", "tea pass benefits package", "employee tea pass benefits", "tea pass benefits included", "tea-pass benefits", "tea pass benefits plan", "tea pass benefits offered", "includes tea pass benefits", "free tea pass benefits", "a tea pass benefit", "the tea pass benefit", "(tea pass benefit)", "tea pass benefit?", "tea pass benefit:", "tea pass benefits program provided", "tea\u2013pass benefit", "a tea pass benefits", "the tea pass benefits", "free tea pass benefits program", "includes tea pass benefit program", "free tea pass benefit program", "tea pass benefit available", "tea pass benefits available", "employee tea pass benefits program", "our tea pass benefit", "with tea pass benefit", "tea pass\u2013benefit", "tea pass benefit for employees", "tea pass benefits for employees", "tea pass benefit for all employees", "tea pass benefits for all employees", "tea pass benefit for staff", "tea pass benefits for staff", "tea pass benefit for all staff", "tea pass benefits for all staff", "tea\u2014pass benefit", "tea pass\u2014benefit", "tea\u2014pass benefits", "tea pass\u2014benefits", "tea\u2013pass benefits", "tea pass\u2013benefits", "tea pass-benefits", "tea-pass-benefits", "tea pass-benefits program", "tea-pass benefits program", "tea-pass benefit program", "tea-pass benefit plan", "tea-pass benefits plan", "tea pass benefit programs"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tea pass benefits programs", "tea pass benefits-program", "tea\u2013pass benefit program", "tea\u2014pass benefit program", "a tea pass benefit program", "the tea pass benefit program", "a tea pass benefits program", "tea\u2013pass\u2013benefit", "tea\u2013pass\u2013benefits", "tea\u2014pass\u2014benefit", "tea pass benefit for team", "tea pass benefits for team", "tea pass benefit for the team", "tea pass benefits for the team", "including tea pass benefit", "including tea pass benefits", "includes a tea pass benefit", "includes the tea pass benefit", "including a tea pass benefit", "including the tea pass benefit", "your tea pass benefit", "tea pass benefit packages", "tea pass benefit plans", "tea pass benefits packages", "tea pass benefits plans", "tea pass benefit for everyone", "tea pass benefits for everyone", "tea pass benefit for members", "tea pass benefit for workers", "tea\u2014pass\u2014benefits", "tea pass benefit for team members", "tea pass benefits for team members", "tea pass benefit for the team members", "tea pass benefits for the team members", "tea pass benefit for all team members", "tea pass benefit for colleagues", "tea pass benefits for colleagues", "tea pass benefit for teammates", "tea pass benefits for teammates", "tea pass benefits for workers", "tea pass benefit for all workers", "tea pass benefit for personnel", "tea pass benefits for personnel", "tea pass benefits for all workers", "tea pass benefits for all team members", "tea pass benefit for all colleagues", "tea pass benefits for all colleagues", "tea pass benefit for all teammates", "tea pass benefits for all teammates", "tea pass benefit for all personnel", "tea pass benefits for all personnel", "tea pass benefits for all members", "tea pass benefit for all members", "tea pass benefit program for employees", "tea pass benefits program for employees", "tea pass benefit plan for staff", "tea pass benefits plan for staff", "tea pass benefit program for staff", "tea pass benefit plan for employees", "tea pass benefits program for staff", "tea pass benefits plan for employees", "tea pass benefit for our staff", "tea pass benefits for our staff", "tea pass benefit for our team", "tea pass benefits for our team", "tea pass benefit for our employees", "employee tea pass benefit program", "employee tea pass benefit plan", "employees tea pass benefit program", "staff tea pass benefit program", "monthly tea pass benefit", "monthly tea pass benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tea pass benefit.").must).toEqual(onlySql);
  expect(post("tea  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
