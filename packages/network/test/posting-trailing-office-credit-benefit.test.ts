import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["office credit benefit", "office credit benefit program", "office credit provided benefit", "office credit allowance benefit", "office credit stipend benefit", "office credit coverage benefit", "office credit perk benefit program", "office credit access benefit program", "office credit benefit provided", "employee office credit benefit", "office credit benefit program provided", "office credit benefits", "office credit benefit included", "office credit benefit package", "includes office credit benefit", "free office credit benefit", "office credit benefit-program", "office-credit benefit-program", "office credit benefit plan", "office credit benefit offered", "office credit benefits program", "office credit-benefit", "office-credit benefit", "office-credit-benefit", "office credit-benefit program", "office credit benefits package", "employee office credit benefits", "office credit benefits included", "office-credit benefits", "office credit benefits plan", "office credit benefits offered", "includes office credit benefits", "free office credit benefits", "a office credit benefit", "the office credit benefit", "(office credit benefit)", "office credit benefit?", "office credit benefit:", "office credit benefits program provided", "office\u2013credit benefit", "a office credit benefits", "the office credit benefits", "free office credit benefits program", "includes office credit benefit program", "free office credit benefit program", "office credit benefit available", "office credit benefits available", "employee office credit benefits program", "our office credit benefit", "with office credit benefit", "office credit\u2013benefit", "office credit benefit for employees", "office credit benefit for team members", "office credit benefits for team members", "office credit benefit for colleagues", "office credit benefits for colleagues", "office credit benefit for teammates", "office credit benefits for teammates", "office credit benefits for workers", "office credit benefit for all workers", "office credit benefit for personnel", "office credit benefits for personnel", "office credit benefits for all workers", "office credit benefit for all colleagues", "office credit benefit for all teammates", "office credit benefits for all teammates", "office credit benefit for all personnel", "office credit benefits for all personnel", "office credit benefits for all members", "office credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["office credit benefits for employees", "office credit benefit for all employees", "office credit benefits for all employees", "office credit benefit for staff", "office credit benefits for staff", "office credit benefit for all staff", "office credit benefits for all staff", "office\u2014credit benefit", "office credit\u2014benefit", "office\u2014credit benefits", "office credit\u2014benefits", "office\u2013credit benefits", "office credit\u2013benefits", "office credit-benefits", "office-credit-benefits", "office credit-benefits program", "office-credit benefits program", "office-credit benefit program", "office-credit benefit plan", "office-credit benefits plan", "office credit benefit programs", "office credit benefits programs", "office credit benefits-program", "office\u2013credit benefit program", "office\u2014credit benefit program", "a office credit benefit program", "the office credit benefit program", "a office credit benefits program", "office\u2013credit\u2013benefit", "office\u2013credit\u2013benefits", "office\u2014credit\u2014benefit", "office credit benefit for team", "office credit benefits for team", "office credit benefit for the team", "office credit benefits for the team", "including office credit benefit", "including office credit benefits", "includes a office credit benefit", "includes the office credit benefit", "including a office credit benefit", "including the office credit benefit", "your office credit benefit", "office credit benefit packages", "office credit benefit plans", "office credit benefits packages", "office credit benefits plans", "office credit benefit for everyone", "office credit benefits for everyone", "office credit benefit for members", "office credit benefit for workers", "office\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("office credit benefit.").must).toEqual(onlySql);
  expect(post("office  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
