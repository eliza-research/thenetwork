import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["safety training benefit", "safety training benefit program", "safety training provided benefit", "safety training allowance benefit", "safety training stipend benefit", "safety training coverage benefit", "safety training perk benefit program", "safety training access benefit program", "safety training benefit provided", "employee safety training benefit", "safety training benefit program provided", "safety training benefits", "safety training benefit included", "safety training benefit package", "includes safety training benefit", "free safety training benefit", "safety training benefit-program", "safety-training benefit-program", "safety training benefit plan", "safety training benefit offered", "safety training benefits program", "safety training-benefit", "safety-training benefit", "safety-training-benefit", "safety training-benefit program", "safety training benefits package", "employee safety training benefits", "safety training benefits included", "safety-training benefits", "safety training benefits plan", "safety training benefits offered", "includes safety training benefits", "free safety training benefits", "a safety training benefit", "the safety training benefit", "(safety training benefit)", "safety training benefit?", "safety training benefit:", "safety\u2013training benefit", "a safety training benefits", "the safety training benefits", "free safety training benefits program", "includes safety training benefit program", "free safety training benefit program", "safety training benefit available", "safety training benefits available", "our safety training benefit", "with safety training benefit", "safety training\u2013benefit", "safety training benefit for employees", "safety training benefits for employees", "safety training benefit for staff", "safety training benefits for staff", "safety training benefit for all staff", "safety training benefits for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["safety\u2014training benefit", "safety training\u2014benefit", "safety\u2014training benefits", "safety training\u2014benefits", "safety\u2013training benefits", "safety training\u2013benefits", "safety training-benefits", "safety-training-benefits", "safety training-benefits program", "safety-training benefits program", "safety training benefit for all employees", "safety training benefits for all employees", "safety-training benefit program", "safety-training benefit plan", "safety-training benefits plan", "safety training benefit programs", "safety training benefits programs", "safety training benefits-program", "safety\u2013training benefit program", "safety\u2014training benefit program", "a safety training benefit program", "the safety training benefit program", "a safety training benefits program", "safety\u2013training\u2013benefit", "safety\u2013training\u2013benefits", "safety\u2014training\u2014benefit", "safety training benefit for team", "safety training benefits for team", "safety training benefit for the team", "safety training benefits for the team", "including safety training benefit", "including safety training benefits", "includes a safety training benefit", "includes the safety training benefit", "including a safety training benefit", "including the safety training benefit", "your safety training benefit", "safety training benefit packages", "safety training benefit plans", "safety training benefits packages", "safety training benefits plans", "safety training benefit for everyone", "safety training benefits for everyone", "safety training benefit for members", "safety training benefit for workers", "safety\u2014training\u2014benefits", "safety training benefit for team members", "safety training benefit for colleagues", "safety training benefits for colleagues", "safety training benefit for teammates", "safety training benefits for teammates", "safety training benefits for workers", "safety training benefit for all workers", "safety training benefit for personnel", "safety training benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("safety training benefit.").must).toEqual(onlySql);
  expect(post("safety  training benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
