import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["heating credit benefit", "heating credit benefit program", "heating credit provided benefit", "heating credit allowance benefit", "heating credit stipend benefit", "heating credit coverage benefit", "heating credit perk benefit program", "heating credit access benefit program", "heating credit benefit provided", "employee heating credit benefit", "heating credit benefit program provided", "heating credit benefits", "heating credit benefit included", "heating credit benefit package", "includes heating credit benefit", "free heating credit benefit", "heating credit benefit-program", "heating-credit benefit-program", "heating credit benefit plan", "heating credit benefit offered", "heating credit benefits program", "heating credit-benefit", "heating-credit benefit", "heating-credit-benefit", "heating credit-benefit program", "heating credit benefits package", "employee heating credit benefits", "heating credit benefits included", "heating-credit benefits", "heating credit benefits plan", "heating credit benefits offered", "includes heating credit benefits", "free heating credit benefits", "a heating credit benefit", "the heating credit benefit", "(heating credit benefit)", "heating credit benefit?", "heating credit benefit:", "heating credit benefits program provided", "heating\u2013credit benefit", "a heating credit benefits", "the heating credit benefits", "free heating credit benefits program", "includes heating credit benefit program", "free heating credit benefit program", "heating credit benefit available", "heating credit benefits available", "employee heating credit benefits program", "our heating credit benefit", "with heating credit benefit", "heating credit\u2013benefit", "heating credit benefit for employees", "heating credit benefits for employees", "heating credit benefit for all employees", "heating credit benefit for staff", "heating credit benefits for staff", "heating credit benefit for all staff", "heating credit benefits for all staff", "heating\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["heating credit\u2014benefit", "heating\u2014credit benefits", "heating credit\u2014benefits", "heating\u2013credit benefits", "heating credit\u2013benefits", "heating credit-benefits", "heating-credit-benefits", "heating credit-benefits program", "heating-credit benefits program", "heating credit benefits for all employees", "heating-credit benefit program", "heating-credit benefit plan", "heating-credit benefits plan", "heating credit benefit programs", "heating credit benefits programs", "heating credit benefits-program", "heating\u2013credit benefit program", "heating\u2014credit benefit program", "a heating credit benefit program", "the heating credit benefit program", "a heating credit benefits program", "heating\u2013credit\u2013benefit", "heating\u2013credit\u2013benefits", "heating\u2014credit\u2014benefit", "heating credit benefit for team", "heating credit benefits for team", "heating credit benefit for the team", "heating credit benefits for the team", "including heating credit benefit", "including heating credit benefits", "includes a heating credit benefit", "includes the heating credit benefit", "including a heating credit benefit", "including the heating credit benefit", "your heating credit benefit", "heating credit benefit packages", "heating credit benefit plans", "heating credit benefits packages", "heating credit benefits plans", "heating credit benefit for everyone", "heating credit benefits for everyone", "heating credit benefit for members", "heating credit benefit for workers", "heating\u2014credit\u2014benefits", "heating credit benefit for team members", "heating credit benefits for team members", "heating credit benefit for colleagues", "heating credit benefits for colleagues", "heating credit benefit for teammates", "heating credit benefits for teammates", "heating credit benefits for workers", "heating credit benefit for all workers", "heating credit benefit for personnel", "heating credit benefits for personnel", "heating credit benefits for all workers", "heating credit benefit for all teammates", "heating credit benefit for all personnel", "heating credit benefits for all members", "heating credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("heating credit benefit.").must).toEqual(onlySql);
  expect(post("heating  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
