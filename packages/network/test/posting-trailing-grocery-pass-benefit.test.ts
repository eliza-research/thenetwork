import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["grocery pass benefit", "grocery pass benefit program", "grocery pass provided benefit", "grocery pass allowance benefit", "grocery pass stipend benefit", "grocery pass coverage benefit", "grocery pass perk benefit program", "grocery pass access benefit program", "grocery pass benefit provided", "employee grocery pass benefit", "grocery pass benefit program provided", "grocery pass benefits", "grocery pass benefit included", "grocery pass benefit package", "includes grocery pass benefit", "free grocery pass benefit", "grocery pass benefit-program", "grocery-pass benefit-program", "grocery pass benefit plan", "grocery pass benefit offered", "grocery pass benefits program", "grocery pass-benefit", "grocery-pass benefit", "grocery-pass-benefit", "grocery pass-benefit program", "grocery pass benefits package", "employee grocery pass benefits", "grocery pass benefits included", "grocery-pass benefits", "grocery pass benefits plan", "grocery pass benefits offered", "includes grocery pass benefits", "free grocery pass benefits", "a grocery pass benefit", "the grocery pass benefit", "(grocery pass benefit)", "grocery pass benefit?", "grocery pass benefit:", "grocery pass benefits program provided", "grocery\u2013pass benefit", "a grocery pass benefits", "the grocery pass benefits", "free grocery pass benefits program", "includes grocery pass benefit program", "free grocery pass benefit program", "grocery pass benefit available", "grocery pass benefits available", "employee grocery pass benefits program", "our grocery pass benefit", "with grocery pass benefit", "grocery pass\u2013benefit", "grocery pass benefit for employees", "grocery pass benefits for employees", "grocery pass benefit for all employees", "grocery pass benefits for all employees", "grocery pass benefit for staff", "grocery pass benefits for staff", "grocery pass benefit for all staff", "grocery pass benefits for all staff", "grocery\u2014pass benefit", "grocery pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["grocery\u2014pass benefits", "grocery pass\u2014benefits", "grocery\u2013pass benefits", "grocery pass\u2013benefits", "grocery pass-benefits", "grocery-pass-benefits", "grocery pass-benefits program", "grocery-pass benefits program", "grocery-pass benefit program", "grocery-pass benefit plan", "grocery-pass benefits plan", "grocery pass benefit programs", "grocery pass benefits programs", "grocery pass benefits-program", "grocery\u2013pass benefit program", "grocery\u2014pass benefit program", "a grocery pass benefit program", "the grocery pass benefit program", "a grocery pass benefits program", "grocery\u2013pass\u2013benefit", "grocery\u2013pass\u2013benefits", "grocery\u2014pass\u2014benefit", "grocery pass benefit for team", "grocery pass benefits for team", "grocery pass benefit for the team", "grocery pass benefits for the team", "including grocery pass benefit", "including grocery pass benefits", "includes a grocery pass benefit", "includes the grocery pass benefit", "including a grocery pass benefit", "including the grocery pass benefit", "your grocery pass benefit", "grocery pass benefit packages", "grocery pass benefit plans", "grocery pass benefits packages", "grocery pass benefits plans", "grocery pass benefit for everyone", "grocery pass benefits for everyone", "grocery pass benefit for members", "grocery pass benefit for workers", "grocery\u2014pass\u2014benefits", "grocery pass benefit for team members", "grocery pass benefits for team members", "grocery pass benefit for colleagues", "grocery pass benefits for colleagues", "grocery pass benefit for teammates", "grocery pass benefits for teammates", "grocery pass benefits for workers", "grocery pass benefit for all workers", "grocery pass benefit for personnel", "grocery pass benefits for personnel", "grocery pass benefits for all workers", "grocery pass benefit for all colleagues", "grocery pass benefits for all colleagues", "grocery pass benefit for all teammates", "grocery pass benefits for all teammates", "grocery pass benefit for all personnel", "grocery pass benefits for all personnel", "grocery pass benefits for all members", "grocery pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("grocery pass benefit.").must).toEqual(onlySql);
  expect(post("grocery  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
