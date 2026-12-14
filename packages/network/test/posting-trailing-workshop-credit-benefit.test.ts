import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["workshop credit benefit", "workshop credit benefit program", "workshop credit provided benefit", "workshop credit allowance benefit", "workshop credit stipend benefit", "workshop credit coverage benefit", "workshop credit perk benefit program", "workshop credit access benefit program", "workshop credit benefit provided", "employee workshop credit benefit", "workshop credit benefit program provided", "workshop credit benefits", "workshop credit benefit included", "workshop credit benefit package", "includes workshop credit benefit", "free workshop credit benefit", "workshop credit benefit-program", "workshop-credit benefit-program", "workshop credit benefit plan", "workshop credit benefit offered", "workshop credit benefits program", "workshop credit-benefit", "workshop-credit benefit", "workshop-credit-benefit", "workshop credit-benefit program", "workshop credit benefits package", "employee workshop credit benefits", "workshop credit benefits included", "workshop-credit benefits", "workshop credit benefits plan", "workshop credit benefits offered", "includes workshop credit benefits", "free workshop credit benefits", "a workshop credit benefit", "the workshop credit benefit", "(workshop credit benefit)", "workshop credit benefit?", "workshop credit benefit:", "workshop\u2013credit benefit", "a workshop credit benefits", "the workshop credit benefits", "free workshop credit benefits program", "includes workshop credit benefit program", "free workshop credit benefit program", "workshop credit benefit available", "workshop credit benefits available", "our workshop credit benefit", "with workshop credit benefit", "workshop credit\u2013benefit", "workshop credit benefit for employees", "workshop credit benefits for employees", "workshop credit benefit for staff", "workshop credit benefits for staff", "workshop credit benefit for all staff", "workshop credit benefits for all staff", "workshop credit benefits for all workers", "workshop credit benefits for all members", "workshop credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["workshop\u2014credit benefit", "workshop credit\u2014benefit", "workshop\u2014credit benefits", "workshop credit\u2014benefits", "workshop\u2013credit benefits", "workshop credit\u2013benefits", "workshop credit-benefits", "workshop-credit-benefits", "workshop credit-benefits program", "workshop-credit benefits program", "workshop credit benefit for all employees", "workshop credit benefits for all employees", "workshop-credit benefit program", "workshop-credit benefit plan", "workshop-credit benefits plan", "workshop credit benefit programs", "workshop credit benefits programs", "workshop credit benefits-program", "workshop\u2013credit benefit program", "workshop\u2014credit benefit program", "a workshop credit benefit program", "the workshop credit benefit program", "a workshop credit benefits program", "workshop\u2013credit\u2013benefit", "workshop\u2013credit\u2013benefits", "workshop\u2014credit\u2014benefit", "workshop credit benefit for team", "workshop credit benefits for team", "workshop credit benefit for the team", "workshop credit benefits for the team", "including workshop credit benefit", "including workshop credit benefits", "includes a workshop credit benefit", "includes the workshop credit benefit", "including a workshop credit benefit", "including the workshop credit benefit", "your workshop credit benefit", "workshop credit benefit packages", "workshop credit benefit plans", "workshop credit benefits packages", "workshop credit benefits plans", "workshop credit benefit for everyone", "workshop credit benefits for everyone", "workshop credit benefit for members", "workshop credit benefit for workers", "workshop\u2014credit\u2014benefits", "workshop credit benefit for team members", "workshop credit benefit for colleagues", "workshop credit benefits for colleagues", "workshop credit benefit for teammates", "workshop credit benefits for teammates", "workshop credit benefits for workers", "workshop credit benefit for all workers", "workshop credit benefit for personnel", "workshop credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("workshop credit benefit.").must).toEqual(onlySql);
  expect(post("workshop  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
