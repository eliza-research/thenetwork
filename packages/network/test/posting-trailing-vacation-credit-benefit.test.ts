import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vacation credit benefit", "vacation credit benefit program", "vacation credit provided benefit", "vacation credit allowance benefit", "vacation credit stipend benefit", "vacation credit coverage benefit", "vacation credit perk benefit program", "vacation credit access benefit program", "vacation credit benefit provided", "employee vacation credit benefit", "vacation credit benefit program provided", "vacation credit benefits", "vacation credit benefit included", "vacation credit benefit package", "includes vacation credit benefit", "free vacation credit benefit", "vacation credit benefit-program", "vacation-credit benefit-program", "vacation credit benefit plan", "vacation credit benefit offered", "vacation credit benefits program", "vacation credit-benefit", "vacation-credit benefit", "vacation-credit-benefit", "vacation credit-benefit program", "vacation credit benefits package", "employee vacation credit benefits", "vacation credit benefits included", "vacation-credit benefits", "vacation credit benefits plan", "vacation credit benefits offered", "includes vacation credit benefits", "free vacation credit benefits", "a vacation credit benefit", "the vacation credit benefit", "(vacation credit benefit)", "vacation credit benefit?", "vacation credit benefit:", "vacation\u2013credit benefit", "a vacation credit benefits", "the vacation credit benefits", "free vacation credit benefits program", "includes vacation credit benefit program", "free vacation credit benefit program", "vacation credit benefit available", "vacation credit benefits available", "our vacation credit benefit", "with vacation credit benefit", "vacation credit\u2013benefit", "vacation credit benefit for employees", "vacation credit benefits for employees", "vacation credit benefit for staff", "vacation credit benefits for staff", "vacation credit benefit for all staff", "vacation credit benefits for all staff", "vacation credit benefits for all workers", "vacation credit benefits for all members", "vacation credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vacation\u2014credit benefit", "vacation credit\u2014benefit", "vacation\u2014credit benefits", "vacation credit\u2014benefits", "vacation\u2013credit benefits", "vacation credit\u2013benefits", "vacation credit-benefits", "vacation-credit-benefits", "vacation credit-benefits program", "vacation-credit benefits program", "vacation credit benefit for all employees", "vacation credit benefits for all employees", "vacation-credit benefit program", "vacation-credit benefit plan", "vacation-credit benefits plan", "vacation credit benefit programs", "vacation credit benefits programs", "vacation credit benefits-program", "vacation\u2013credit benefit program", "vacation\u2014credit benefit program", "a vacation credit benefit program", "the vacation credit benefit program", "a vacation credit benefits program", "vacation\u2013credit\u2013benefit", "vacation\u2013credit\u2013benefits", "vacation\u2014credit\u2014benefit", "vacation credit benefit for team", "vacation credit benefits for team", "vacation credit benefit for the team", "vacation credit benefits for the team", "including vacation credit benefit", "including vacation credit benefits", "includes a vacation credit benefit", "includes the vacation credit benefit", "including a vacation credit benefit", "including the vacation credit benefit", "your vacation credit benefit", "vacation credit benefit packages", "vacation credit benefit plans", "vacation credit benefits packages", "vacation credit benefits plans", "vacation credit benefit for everyone", "vacation credit benefits for everyone", "vacation credit benefit for members", "vacation credit benefit for workers", "vacation\u2014credit\u2014benefits", "vacation credit benefit for team members", "vacation credit benefit for colleagues", "vacation credit benefits for colleagues", "vacation credit benefit for teammates", "vacation credit benefits for teammates", "vacation credit benefits for workers", "vacation credit benefit for all workers", "vacation credit benefit for personnel", "vacation credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vacation credit benefit.").must).toEqual(onlySql);
  expect(post("vacation  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
