import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["utility credit benefit", "utility credit benefit program", "utility credit provided benefit", "utility credit allowance benefit", "utility credit stipend benefit", "utility credit coverage benefit", "utility credit perk benefit program", "utility credit access benefit program", "utility credit benefit provided", "employee utility credit benefit", "utility credit benefit program provided", "utility credit benefits", "utility credit benefit included", "utility credit benefit package", "includes utility credit benefit", "free utility credit benefit", "utility credit benefit-program", "utility-credit benefit-program", "utility credit benefit plan", "utility credit benefit offered", "utility credit benefits program", "utility credit-benefit", "utility-credit benefit", "utility-credit-benefit", "utility credit-benefit program", "utility credit benefits package", "employee utility credit benefits", "utility credit benefits included", "utility-credit benefits", "utility credit benefits plan", "utility credit benefits offered", "includes utility credit benefits", "free utility credit benefits", "a utility credit benefit", "the utility credit benefit", "(utility credit benefit)", "utility credit benefit?", "utility credit benefit:", "utility credit benefits program provided", "utility\u2013credit benefit", "a utility credit benefits", "the utility credit benefits", "free utility credit benefits program", "includes utility credit benefit program", "free utility credit benefit program", "utility credit benefit available", "utility credit benefits available", "employee utility credit benefits program", "our utility credit benefit", "with utility credit benefit", "utility credit\u2013benefit", "utility credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["utility credit benefits for employees", "utility credit benefit for all employees", "utility credit benefit for staff", "utility credit benefits for staff", "utility credit benefit for all staff", "utility credit benefits for all staff", "utility\u2014credit benefit", "utility credit\u2014benefit", "utility\u2014credit benefits", "utility credit\u2014benefits", "utility\u2013credit benefits", "utility credit\u2013benefits", "utility credit-benefits", "utility-credit-benefits", "utility credit-benefits program", "utility-credit benefits program", "utility credit benefits for all employees", "utility-credit benefit program", "utility-credit benefit plan", "utility-credit benefits plan", "utility credit benefit programs", "utility credit benefits programs", "utility credit benefits-program", "utility\u2013credit benefit program", "utility\u2014credit benefit program", "a utility credit benefit program", "the utility credit benefit program", "a utility credit benefits program", "utility\u2013credit\u2013benefit", "utility\u2013credit\u2013benefits", "utility\u2014credit\u2014benefit", "utility credit benefit for team", "utility credit benefits for team", "utility credit benefit for the team", "utility credit benefits for the team", "including utility credit benefit", "including utility credit benefits", "includes a utility credit benefit", "includes the utility credit benefit", "including a utility credit benefit", "including the utility credit benefit", "your utility credit benefit", "utility credit benefit packages", "utility credit benefit plans", "utility credit benefits packages", "utility credit benefits plans", "utility credit benefit for everyone", "utility credit benefits for everyone", "utility credit benefit for members", "utility credit benefit for workers", "utility\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("utility credit benefit.").must).toEqual(onlySql);
  expect(post("utility  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
