import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["spa credit benefit", "spa credit benefit program", "spa credit provided benefit", "spa credit allowance benefit", "spa credit stipend benefit", "spa credit coverage benefit", "spa credit perk benefit program", "spa credit access benefit program", "spa credit benefit provided", "employee spa credit benefit", "spa credit benefit program provided", "spa credit benefits", "spa credit benefit included", "spa credit benefit package", "includes spa credit benefit", "free spa credit benefit", "spa credit benefit-program", "spa-credit benefit-program", "spa credit benefit plan", "spa credit benefit offered", "spa credit benefits program", "spa credit-benefit", "spa-credit benefit", "spa-credit-benefit", "spa credit-benefit program", "spa credit benefits package", "employee spa credit benefits", "spa credit benefits included", "spa-credit benefits", "spa credit benefits plan", "spa credit benefits offered", "includes spa credit benefits", "free spa credit benefits", "a spa credit benefit", "the spa credit benefit", "(spa credit benefit)", "spa credit benefit?", "spa credit benefit:", "spa credit benefits program provided", "spa\u2013credit benefit", "a spa credit benefits", "the spa credit benefits", "free spa credit benefits program", "includes spa credit benefit program", "free spa credit benefit program", "spa credit benefit available", "spa credit benefits available", "employee spa credit benefits program", "our spa credit benefit", "with spa credit benefit", "spa credit\u2013benefit", "spa credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["spa credit benefits for employees", "spa credit benefit for all employees", "spa credit benefits for all employees", "spa credit benefit for staff", "spa credit benefits for staff", "spa credit benefit for all staff", "spa credit benefits for all staff", "spa\u2014credit benefit", "spa credit\u2014benefit", "spa\u2014credit benefits", "spa credit\u2014benefits", "spa\u2013credit benefits", "spa credit\u2013benefits", "spa credit-benefits", "spa-credit-benefits", "spa credit-benefits program", "spa-credit benefits program", "spa-credit benefit program", "spa-credit benefit plan", "spa-credit benefits plan", "spa credit benefit programs", "spa credit benefits programs", "spa credit benefits-program", "spa\u2013credit benefit program", "spa\u2014credit benefit program", "a spa credit benefit program", "the spa credit benefit program", "a spa credit benefits program", "spa\u2013credit\u2013benefit", "spa\u2013credit\u2013benefits", "spa\u2014credit\u2014benefit", "spa credit benefit for team", "spa credit benefits for team", "spa credit benefit for the team", "spa credit benefits for the team", "including spa credit benefit", "including spa credit benefits", "includes a spa credit benefit", "includes the spa credit benefit", "including a spa credit benefit", "including the spa credit benefit", "your spa credit benefit", "spa credit benefit packages", "spa credit benefit plans", "spa credit benefits packages", "spa credit benefits plans", "spa credit benefit for everyone", "spa credit benefits for everyone", "spa credit benefit for members", "spa credit benefit for workers", "spa\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("spa credit benefit.").must).toEqual(onlySql);
  expect(post("spa  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
