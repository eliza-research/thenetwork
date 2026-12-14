import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["train credit benefit", "train credit benefit program", "train credit provided benefit", "train credit allowance benefit", "train credit stipend benefit", "train credit coverage benefit", "train credit perk benefit program", "train credit access benefit program", "train credit benefit provided", "employee train credit benefit", "train credit benefit program provided", "train credit benefits", "train credit benefit included", "train credit benefit package", "includes train credit benefit", "free train credit benefit", "train credit benefit-program", "train-credit benefit-program", "train credit benefit plan", "train credit benefit offered", "train credit benefits program", "train credit-benefit", "train-credit benefit", "train-credit-benefit", "train credit-benefit program", "train credit benefits package", "employee train credit benefits", "train credit benefits included", "train-credit benefits", "train credit benefits plan", "train credit benefits offered", "includes train credit benefits", "free train credit benefits", "a train credit benefit", "the train credit benefit", "(train credit benefit)", "train credit benefit?", "train credit benefit:", "train credit benefits program provided", "train\u2013credit benefit", "a train credit benefits", "the train credit benefits", "free train credit benefits program", "includes train credit benefit program", "free train credit benefit program", "train credit benefit available", "train credit benefits available", "employee train credit benefits program", "our train credit benefit", "with train credit benefit", "train credit\u2013benefit", "train credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["train credit benefits for employees", "train credit benefit for all employees", "train credit benefits for all employees", "train credit benefit for staff", "train credit benefits for staff", "train credit benefit for all staff", "train credit benefits for all staff", "train\u2014credit benefit", "train credit\u2014benefit", "train\u2014credit benefits", "train credit\u2014benefits", "train\u2013credit benefits", "train credit\u2013benefits", "train credit-benefits", "train-credit-benefits", "train credit-benefits program", "train-credit benefits program", "train-credit benefit program", "train-credit benefit plan", "train-credit benefits plan", "train credit benefit programs", "train credit benefits programs", "train credit benefits-program", "train\u2013credit benefit program", "train\u2014credit benefit program", "a train credit benefit program", "the train credit benefit program", "a train credit benefits program", "train\u2013credit\u2013benefit", "train\u2013credit\u2013benefits", "train\u2014credit\u2014benefit", "train credit benefit for team", "train credit benefits for team", "train credit benefit for the team", "train credit benefits for the team", "including train credit benefit", "including train credit benefits", "includes a train credit benefit", "includes the train credit benefit", "including a train credit benefit", "including the train credit benefit", "your train credit benefit", "train credit benefit packages", "train credit benefit plans", "train credit benefits packages", "train credit benefits plans", "train credit benefit for everyone", "train credit benefits for everyone", "train credit benefit for members", "train credit benefit for workers", "train\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("train credit benefit.").must).toEqual(onlySql);
  expect(post("train  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
