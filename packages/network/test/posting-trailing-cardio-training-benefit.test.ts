import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cardio training benefit", "cardio training benefit program", "cardio training provided benefit", "cardio training allowance benefit", "cardio training stipend benefit", "cardio training coverage benefit", "cardio training perk benefit program", "cardio training access benefit program", "cardio training benefit provided", "employee cardio training benefit", "cardio training benefit program provided", "cardio training benefits", "cardio training benefit included", "cardio training benefit package", "includes cardio training benefit", "free cardio training benefit", "cardio training benefit-program", "cardio-training benefit-program", "cardio training benefit plan", "cardio training benefit offered", "cardio training benefits program", "cardio training-benefit", "cardio-training benefit", "cardio-training-benefit", "cardio training-benefit program", "cardio training benefits package", "employee cardio training benefits", "cardio training benefits included", "cardio-training benefits", "cardio training benefits plan", "cardio training benefits offered", "includes cardio training benefits", "free cardio training benefits", "a cardio training benefit", "the cardio training benefit", "(cardio training benefit)", "cardio training benefit?", "cardio training benefit:", "cardio\u2013training benefit", "a cardio training benefits", "the cardio training benefits", "free cardio training benefits program", "includes cardio training benefit program", "including cardio training benefit", "including cardio training benefits", "includes a cardio training benefit", "includes the cardio training benefit", "including a cardio training benefit", "including the cardio training benefit", "your cardio training benefit", "cardio training benefit packages", "cardio training benefit plans", "cardio training benefits packages", "cardio training benefits plans", "cardio training benefit for everyone", "cardio training benefits for everyone", "cardio training benefit for members", "cardio training benefit for workers", "cardio\u2014training\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free cardio training benefit program", "cardio training benefit available", "cardio training benefits available", "our cardio training benefit", "with cardio training benefit", "cardio training\u2013benefit", "cardio training benefit for employees", "cardio training benefits for employees", "cardio training benefit for staff", "cardio training benefits for staff", "cardio training benefit for all staff", "cardio training benefits for all staff", "cardio\u2014training benefit", "cardio training\u2014benefit", "cardio\u2014training benefits", "cardio training\u2014benefits", "cardio\u2013training benefits", "cardio training\u2013benefits", "cardio training-benefits", "cardio-training-benefits", "cardio training-benefits program", "cardio-training benefits program", "cardio training benefit for all employees", "cardio training benefits for all employees", "cardio-training benefit program", "cardio-training benefit plan", "cardio-training benefits plan", "cardio training benefit programs", "cardio training benefits programs", "cardio training benefits-program", "cardio\u2013training benefit program", "cardio\u2014training benefit program", "a cardio training benefit program", "the cardio training benefit program", "a cardio training benefits program", "cardio\u2013training\u2013benefit", "cardio\u2013training\u2013benefits", "cardio\u2014training\u2014benefit", "cardio training benefit for team", "cardio training benefits for team", "cardio training benefit for the team", "cardio training benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cardio training benefit.").must).toEqual(onlySql);
  expect(post("cardio  training benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
