import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fitness credit benefit", "fitness credit benefit program", "fitness credit provided benefit", "fitness credit allowance benefit", "fitness credit stipend benefit", "fitness credit coverage benefit", "fitness credit perk benefit program", "fitness credit access benefit program", "fitness credit benefit provided", "employee fitness credit benefit", "fitness credit benefit program provided", "fitness credit benefits", "fitness credit benefit included", "fitness credit benefit package", "includes fitness credit benefit", "free fitness credit benefit", "fitness credit benefit-program", "fitness-credit benefit-program", "fitness credit benefit plan", "fitness credit benefit offered", "fitness credit benefits program", "fitness credit-benefit", "fitness-credit benefit", "fitness-credit-benefit", "fitness credit-benefit program", "fitness credit benefits package", "employee fitness credit benefits", "fitness credit benefits included", "fitness-credit benefits", "fitness credit benefits plan", "fitness credit benefits offered", "includes fitness credit benefits", "free fitness credit benefits", "a fitness credit benefit", "the fitness credit benefit", "(fitness credit benefit)", "fitness credit benefit?", "fitness credit benefit:", "fitness credit benefits program provided", "fitness\u2013credit benefit", "a fitness credit benefits", "the fitness credit benefits", "free fitness credit benefits program", "includes fitness credit benefit program", "free fitness credit benefit program", "fitness credit benefit available", "fitness credit benefits available", "employee fitness credit benefits program", "our fitness credit benefit", "with fitness credit benefit", "fitness credit\u2013benefit", "fitness credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fitness credit benefits for employees", "fitness credit benefit for all employees", "fitness credit benefit for staff", "fitness credit benefits for staff", "fitness credit benefit for all staff", "fitness credit benefits for all staff", "fitness\u2014credit benefit", "fitness credit\u2014benefit", "fitness\u2014credit benefits", "fitness credit\u2014benefits", "fitness\u2013credit benefits", "fitness credit\u2013benefits", "fitness credit-benefits", "fitness-credit-benefits", "fitness credit-benefits program", "fitness-credit benefits program", "fitness credit benefits for all employees", "fitness-credit benefit program", "fitness-credit benefit plan", "fitness-credit benefits plan", "fitness credit benefit programs", "fitness credit benefits programs", "fitness credit benefits-program", "fitness\u2013credit benefit program", "fitness\u2014credit benefit program", "a fitness credit benefit program", "the fitness credit benefit program", "a fitness credit benefits program", "fitness\u2013credit\u2013benefit", "fitness\u2013credit\u2013benefits", "fitness\u2014credit\u2014benefit", "fitness credit benefit for team", "fitness credit benefits for team", "fitness credit benefit for the team", "fitness credit benefits for the team", "including fitness credit benefit", "including fitness credit benefits", "includes a fitness credit benefit", "includes the fitness credit benefit", "including a fitness credit benefit", "including the fitness credit benefit", "your fitness credit benefit", "fitness credit benefit packages", "fitness credit benefit plans", "fitness credit benefits packages", "fitness credit benefits plans", "fitness credit benefit for everyone", "fitness credit benefits for everyone", "fitness credit benefit for members", "fitness credit benefit for workers", "fitness\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fitness credit benefit.").must).toEqual(onlySql);
  expect(post("fitness  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
