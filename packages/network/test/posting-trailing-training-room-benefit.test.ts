import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["training room benefit", "training room benefit program", "training room provided benefit", "training room allowance benefit", "training room stipend benefit", "training room coverage benefit", "training room perk benefit program", "training room access benefit program", "training room benefit provided", "employee training room benefit", "training room benefit program provided", "training room benefits", "training room benefit included", "training room benefit package", "includes training room benefit", "free training room benefit", "training room benefit-program", "training-room benefit-program", "training room benefit plan", "training room benefit offered", "training room benefits program", "training room-benefit", "training-room benefit", "training-room-benefit", "training room-benefit program", "training room benefits package", "employee training room benefits", "training room benefits included", "training-room benefits", "training room benefits plan", "training room benefits offered", "includes training room benefits", "free training room benefits", "a training room benefit", "the training room benefit", "(training room benefit)", "training room benefit?", "training room benefit:", "training room benefits program provided", "training\u2013room benefit", "a training room benefits", "the training room benefits", "free training room benefits program", "includes training room benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free training room benefit program", "training room benefit available", "training room benefits available", "employee training room benefits program", "our training room benefit", "with training room benefit", "training room\u2013benefit", "training room benefit for employees", "training room benefits for employees", "training room benefit for all employees", "training room benefits for all employees", "training room benefit for staff", "training room benefits for staff", "training room benefit for all staff", "training room benefits for all staff", "training\u2014room benefit", "training room\u2014benefit", "training\u2014room benefits", "training room\u2014benefits", "training\u2013room benefits", "training room\u2013benefits", "training room-benefits", "training-room-benefits", "training room-benefits program", "training-room benefits program", "training-room benefit program", "training-room benefit plan", "training-room benefits plan", "training room benefit programs", "training room benefits programs", "training room benefits-program", "training\u2013room benefit program", "training\u2014room benefit program", "a training room benefit program", "the training room benefit program", "a training room benefits program", "training\u2013room\u2013benefit", "training\u2013room\u2013benefits", "training\u2014room\u2014benefit", "training room benefit for team", "training room benefits for team", "training room benefit for the team", "training room benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("training room benefit.").must).toEqual(onlySql);
  expect(post("training  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
