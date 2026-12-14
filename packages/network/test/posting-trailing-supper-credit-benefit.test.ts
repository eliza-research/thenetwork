import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["supper credit benefit", "supper credit benefit program", "supper credit provided benefit", "supper credit allowance benefit", "supper credit stipend benefit", "supper credit coverage benefit", "supper credit perk benefit program", "supper credit access benefit program", "supper credit benefit provided", "employee supper credit benefit", "supper credit benefit program provided", "supper credit benefits", "supper credit benefit included", "supper credit benefit package", "includes supper credit benefit", "free supper credit benefit", "supper credit benefit-program", "supper-credit benefit-program", "supper credit benefit plan", "supper credit benefit offered", "supper credit benefits program", "supper credit-benefit", "supper-credit benefit", "supper-credit-benefit", "supper credit-benefit program", "supper credit benefits package", "employee supper credit benefits", "supper credit benefits included", "supper-credit benefits", "supper credit benefits plan", "supper credit benefits offered", "includes supper credit benefits", "free supper credit benefits", "a supper credit benefit", "the supper credit benefit", "(supper credit benefit)", "supper credit benefit?", "supper credit benefit:", "supper credit benefits program provided", "supper\u2013credit benefit", "a supper credit benefits", "the supper credit benefits", "free supper credit benefits program", "includes supper credit benefit program", "free supper credit benefit program", "supper credit benefit available", "supper credit benefits available", "employee supper credit benefits program", "our supper credit benefit", "with supper credit benefit", "supper credit\u2013benefit", "supper credit benefit for employees", "supper credit benefits for employees", "supper credit benefit for all employees", "supper credit benefits for all employees", "supper credit benefit for staff", "supper credit benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["supper credit benefit for all staff", "supper credit benefits for all staff", "supper\u2014credit benefit", "supper credit\u2014benefit", "supper\u2014credit benefits", "supper credit\u2014benefits", "supper\u2013credit benefits", "supper credit\u2013benefits", "supper credit-benefits", "supper-credit-benefits", "supper credit-benefits program", "supper-credit benefits program", "supper-credit benefit program", "supper-credit benefit plan", "supper-credit benefits plan", "supper credit benefit programs", "supper credit benefits programs", "supper credit benefits-program", "supper\u2013credit benefit program", "supper\u2014credit benefit program", "a supper credit benefit program", "the supper credit benefit program", "a supper credit benefits program", "supper\u2013credit\u2013benefit", "supper\u2013credit\u2013benefits", "supper\u2014credit\u2014benefit", "supper credit benefit for team", "supper credit benefits for team", "supper credit benefit for the team", "supper credit benefits for the team", "including supper credit benefit", "including supper credit benefits", "includes a supper credit benefit", "includes the supper credit benefit", "including a supper credit benefit", "including the supper credit benefit", "your supper credit benefit", "supper credit benefit packages", "supper credit benefit plans", "supper credit benefits packages", "supper credit benefits plans", "supper credit benefit for everyone", "supper credit benefits for everyone", "supper credit benefit for members", "supper credit benefit for workers", "supper\u2014credit\u2014benefits", "supper credit benefit for team members", "supper credit benefits for team members", "supper credit benefit for colleagues", "supper credit benefits for colleagues", "supper credit benefit for teammates", "supper credit benefits for teammates", "supper credit benefits for workers", "supper credit benefit for all workers", "supper credit benefit for personnel", "supper credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("supper credit benefit.").must).toEqual(onlySql);
  expect(post("supper  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
