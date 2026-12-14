import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["learning credit benefit", "learning credit benefit program", "learning credit provided benefit", "learning credit allowance benefit", "learning credit stipend benefit", "learning credit coverage benefit", "learning credit perk benefit program", "learning credit access benefit program", "learning credit benefit provided", "employee learning credit benefit", "learning credit benefit program provided", "learning credit benefits", "learning credit benefit included", "learning credit benefit package", "includes learning credit benefit", "free learning credit benefit", "learning credit benefit-program", "learning-credit benefit-program", "learning credit benefit plan", "learning credit benefit offered", "learning credit benefits program", "learning credit-benefit", "learning-credit benefit", "learning-credit-benefit", "learning credit-benefit program", "learning credit benefits package", "employee learning credit benefits", "learning credit benefits included", "learning-credit benefits", "learning credit benefits plan", "learning credit benefits offered", "includes learning credit benefits", "free learning credit benefits", "a learning credit benefit", "the learning credit benefit", "(learning credit benefit)", "learning credit benefit?", "learning credit benefit:", "learning\u2013credit benefit", "a learning credit benefits", "the learning credit benefits", "free learning credit benefits program", "includes learning credit benefit program", "free learning credit benefit program", "learning credit benefit available", "learning credit benefits available", "our learning credit benefit", "with learning credit benefit", "learning credit\u2013benefit", "learning credit benefit for employees", "learning credit benefits for employees", "learning credit benefit for team members", "learning credit benefit for colleagues", "learning credit benefits for colleagues", "learning credit benefit for teammates", "learning credit benefits for teammates", "learning credit benefits for workers", "learning credit benefit for all workers", "learning credit benefit for personnel", "learning credit benefits for personnel", "learning credit benefits for all workers", "learning credit benefits for all members", "learning credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["learning credit benefit for staff", "learning credit benefits for staff", "learning credit benefit for all staff", "learning credit benefits for all staff", "learning\u2014credit benefit", "learning credit\u2014benefit", "learning\u2014credit benefits", "learning credit\u2014benefits", "learning\u2013credit benefits", "learning credit\u2013benefits", "learning credit-benefits", "learning-credit-benefits", "learning credit-benefits program", "learning-credit benefits program", "learning credit benefit for all employees", "learning credit benefits for all employees", "learning-credit benefit program", "learning-credit benefit plan", "learning-credit benefits plan", "learning credit benefit programs", "learning credit benefits programs", "learning credit benefits-program", "learning\u2013credit benefit program", "learning\u2014credit benefit program", "a learning credit benefit program", "the learning credit benefit program", "a learning credit benefits program", "learning\u2013credit\u2013benefit", "learning\u2013credit\u2013benefits", "learning\u2014credit\u2014benefit", "learning credit benefit for team", "learning credit benefits for team", "learning credit benefit for the team", "learning credit benefits for the team", "including learning credit benefit", "including learning credit benefits", "includes a learning credit benefit", "includes the learning credit benefit", "including a learning credit benefit", "including the learning credit benefit", "your learning credit benefit", "learning credit benefit packages", "learning credit benefit plans", "learning credit benefits packages", "learning credit benefits plans", "learning credit benefit for everyone", "learning credit benefits for everyone", "learning credit benefit for members", "learning credit benefit for workers", "learning\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("learning credit benefit.").must).toEqual(onlySql);
  expect(post("learning  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
