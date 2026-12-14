import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["gym credit benefit", "gym credit benefit program", "gym credit provided benefit", "gym credit allowance benefit", "gym credit stipend benefit", "gym credit coverage benefit", "gym credit perk benefit program", "gym credit access benefit program", "gym credit benefit provided", "employee gym credit benefit", "gym credit benefit program provided", "gym credit benefits", "gym credit benefit included", "gym credit benefit package", "includes gym credit benefit", "free gym credit benefit", "gym credit benefit-program", "gym-credit benefit-program", "gym credit benefit plan", "gym credit benefit offered", "gym credit benefits program", "gym credit-benefit", "gym-credit benefit", "gym-credit-benefit", "gym credit-benefit program", "gym credit benefits package", "employee gym credit benefits", "gym credit benefits included", "gym-credit benefits", "gym credit benefits plan", "gym credit benefits offered", "includes gym credit benefits", "free gym credit benefits", "a gym credit benefit", "the gym credit benefit", "(gym credit benefit)", "gym credit benefit?", "gym credit benefit:", "gym credit benefits program provided", "gym\u2013credit benefit", "a gym credit benefits", "the gym credit benefits", "free gym credit benefits program", "includes gym credit benefit program", "free gym credit benefit program", "gym credit benefit available", "gym credit benefits available", "employee gym credit benefits program", "our gym credit benefit", "with gym credit benefit", "gym credit\u2013benefit", "gym credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["gym credit benefits for employees", "gym credit benefit for all employees", "gym credit benefits for all employees", "gym credit benefit for staff", "gym credit benefits for staff", "gym credit benefit for all staff", "gym credit benefits for all staff", "gym\u2014credit benefit", "gym credit\u2014benefit", "gym\u2014credit benefits", "gym credit\u2014benefits", "gym\u2013credit benefits", "gym credit\u2013benefits", "gym credit-benefits", "gym-credit-benefits", "gym credit-benefits program", "gym-credit benefits program", "gym-credit benefit program", "gym-credit benefit plan", "gym-credit benefits plan", "gym credit benefit programs", "gym credit benefits programs", "gym credit benefits-program", "gym\u2013credit benefit program", "gym\u2014credit benefit program", "a gym credit benefit program", "the gym credit benefit program", "a gym credit benefits program", "gym\u2013credit\u2013benefit", "gym\u2013credit\u2013benefits", "gym\u2014credit\u2014benefit", "gym credit benefit for team", "gym credit benefits for team", "gym credit benefit for the team", "gym credit benefits for the team", "including gym credit benefit", "including gym credit benefits", "includes a gym credit benefit", "includes the gym credit benefit", "including a gym credit benefit", "including the gym credit benefit", "your gym credit benefit", "gym credit benefit packages", "gym credit benefit plans", "gym credit benefits packages", "gym credit benefits plans", "gym credit benefit for everyone", "gym credit benefits for everyone", "gym credit benefit for members", "gym credit benefit for workers", "gym\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("gym credit benefit.").must).toEqual(onlySql);
  expect(post("gym  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
