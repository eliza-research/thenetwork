import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["training credit benefit", "training credit benefit program", "training credit provided benefit", "training credit allowance benefit", "training credit stipend benefit", "training credit coverage benefit", "training credit perk benefit program", "training credit access benefit program", "training credit benefit provided", "employee training credit benefit", "training credit benefit program provided", "training credit benefits", "training credit benefit included", "training credit benefit package", "includes training credit benefit", "free training credit benefit", "training credit benefit-program", "training-credit benefit-program", "training credit benefit plan", "training credit benefit offered", "training credit benefits program", "training credit-benefit", "training-credit benefit", "training-credit-benefit", "training credit-benefit program", "training credit benefits package", "employee training credit benefits", "training credit benefits included", "training-credit benefits", "training credit benefits plan", "training credit benefits offered", "includes training credit benefits", "free training credit benefits", "a training credit benefit", "the training credit benefit", "(training credit benefit)", "training credit benefit?", "training credit benefit:", "training\u2013credit benefit", "a training credit benefits", "the training credit benefits", "free training credit benefits program", "includes training credit benefit program", "free training credit benefit program", "training credit benefit available", "training credit benefits available", "our training credit benefit", "with training credit benefit", "training credit\u2013benefit", "training credit benefit for employees", "training credit benefits for employees", "training credit benefit for team members", "training credit benefit for colleagues", "training credit benefits for colleagues", "training credit benefit for teammates", "training credit benefits for teammates", "training credit benefits for workers", "training credit benefit for all workers", "training credit benefit for personnel", "training credit benefits for personnel", "training credit benefits for all workers", "training credit benefits for all members", "training credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["training credit benefit for staff", "training credit benefits for staff", "training credit benefit for all staff", "training credit benefits for all staff", "training\u2014credit benefit", "training credit\u2014benefit", "training\u2014credit benefits", "training credit\u2014benefits", "training\u2013credit benefits", "training credit\u2013benefits", "training credit-benefits", "training-credit-benefits", "training credit-benefits program", "training-credit benefits program", "training credit benefit for all employees", "training credit benefits for all employees", "training-credit benefit program", "training-credit benefit plan", "training-credit benefits plan", "training credit benefit programs", "training credit benefits programs", "training credit benefits-program", "training\u2013credit benefit program", "training\u2014credit benefit program", "a training credit benefit program", "the training credit benefit program", "a training credit benefits program", "training\u2013credit\u2013benefit", "training\u2013credit\u2013benefits", "training\u2014credit\u2014benefit", "training credit benefit for team", "training credit benefits for team", "training credit benefit for the team", "training credit benefits for the team", "including training credit benefit", "including training credit benefits", "includes a training credit benefit", "includes the training credit benefit", "including a training credit benefit", "including the training credit benefit", "your training credit benefit", "training credit benefit packages", "training credit benefit plans", "training credit benefits packages", "training credit benefits plans", "training credit benefit for everyone", "training credit benefits for everyone", "training credit benefit for members", "training credit benefit for workers", "training\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("training credit benefit.").must).toEqual(onlySql);
  expect(post("training  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
