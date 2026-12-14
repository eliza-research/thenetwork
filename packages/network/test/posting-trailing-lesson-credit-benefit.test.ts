import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lesson credit benefit", "lesson credit benefit program", "lesson credit provided benefit", "lesson credit allowance benefit", "lesson credit stipend benefit", "lesson credit coverage benefit", "lesson credit perk benefit program", "lesson credit access benefit program", "lesson credit benefit provided", "employee lesson credit benefit", "lesson credit benefit program provided", "lesson credit benefits", "lesson credit benefit included", "lesson credit benefit package", "includes lesson credit benefit", "free lesson credit benefit", "lesson credit benefit-program", "lesson-credit benefit-program", "lesson credit benefit plan", "lesson credit benefit offered", "lesson credit benefits program", "lesson credit-benefit", "lesson-credit benefit", "lesson-credit-benefit", "lesson credit-benefit program", "lesson credit benefits package", "employee lesson credit benefits", "lesson credit benefits included", "lesson-credit benefits", "lesson credit benefits plan", "lesson credit benefits offered", "includes lesson credit benefits", "free lesson credit benefits", "a lesson credit benefit", "the lesson credit benefit", "(lesson credit benefit)", "lesson credit benefit?", "lesson credit benefit:", "lesson credit benefits program provided", "lesson\u2013credit benefit", "a lesson credit benefits", "the lesson credit benefits", "free lesson credit benefits program", "includes lesson credit benefit program", "free lesson credit benefit program", "lesson credit benefit available", "lesson credit benefits available", "employee lesson credit benefits program", "our lesson credit benefit", "with lesson credit benefit", "lesson credit\u2013benefit", "lesson credit benefit for employees", "lesson credit benefits for employees", "lesson credit benefit for all employees", "lesson credit benefits for all employees", "lesson credit benefit for staff", "lesson credit benefits for staff", "lesson credit benefit for all staff", "lesson credit benefits for all staff", "lesson\u2014credit benefit", "lesson credit\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lesson\u2014credit benefits", "lesson credit\u2014benefits", "lesson\u2013credit benefits", "lesson credit\u2013benefits", "lesson credit-benefits", "lesson-credit-benefits", "lesson credit-benefits program", "lesson-credit benefits program", "lesson-credit benefit program", "lesson-credit benefit plan", "lesson-credit benefits plan", "lesson credit benefit programs", "lesson credit benefits programs", "lesson credit benefits-program", "lesson\u2013credit benefit program", "lesson\u2014credit benefit program", "a lesson credit benefit program", "the lesson credit benefit program", "a lesson credit benefits program", "lesson\u2013credit\u2013benefit", "lesson\u2013credit\u2013benefits", "lesson\u2014credit\u2014benefit", "lesson credit benefit for team", "lesson credit benefits for team", "lesson credit benefit for the team", "lesson credit benefits for the team", "including lesson credit benefit", "including lesson credit benefits", "includes a lesson credit benefit", "includes the lesson credit benefit", "including a lesson credit benefit", "including the lesson credit benefit", "your lesson credit benefit", "lesson credit benefit packages", "lesson credit benefit plans", "lesson credit benefits packages", "lesson credit benefits plans", "lesson credit benefit for everyone", "lesson credit benefits for everyone", "lesson credit benefit for members", "lesson credit benefit for workers", "lesson\u2014credit\u2014benefits", "lesson credit benefit for team members", "lesson credit benefits for team members", "lesson credit benefit for colleagues", "lesson credit benefits for colleagues", "lesson credit benefit for teammates", "lesson credit benefits for teammates", "lesson credit benefits for workers", "lesson credit benefit for all workers", "lesson credit benefit for personnel", "lesson credit benefits for personnel", "lesson credit benefits for all workers", "lesson credit benefit for all colleagues", "lesson credit benefit for all teammates", "lesson credit benefits for all teammates", "lesson credit benefit for all personnel", "lesson credit benefits for all personnel", "lesson credit benefits for all members", "lesson credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lesson credit benefit.").must).toEqual(onlySql);
  expect(post("lesson  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
