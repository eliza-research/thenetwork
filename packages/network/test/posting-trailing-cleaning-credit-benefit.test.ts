import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cleaning credit benefit", "cleaning credit benefit program", "cleaning credit provided benefit", "cleaning credit allowance benefit", "cleaning credit stipend benefit", "cleaning credit coverage benefit", "cleaning credit perk benefit program", "cleaning credit access benefit program", "cleaning credit benefit provided", "employee cleaning credit benefit", "cleaning credit benefit program provided", "cleaning credit benefits", "cleaning credit benefit included", "cleaning credit benefit package", "includes cleaning credit benefit", "free cleaning credit benefit", "cleaning credit benefit-program", "cleaning-credit benefit-program", "cleaning credit benefit plan", "cleaning credit benefit offered", "cleaning credit benefits program", "cleaning credit-benefit", "cleaning-credit benefit", "cleaning-credit-benefit", "cleaning credit-benefit program", "cleaning credit benefits package", "employee cleaning credit benefits", "cleaning credit benefits included", "cleaning-credit benefits", "cleaning credit benefits plan", "cleaning credit benefits offered", "includes cleaning credit benefits", "free cleaning credit benefits", "a cleaning credit benefit", "the cleaning credit benefit", "(cleaning credit benefit)", "cleaning credit benefit?", "cleaning credit benefit:", "cleaning\u2013credit benefit", "a cleaning credit benefits", "the cleaning credit benefits", "free cleaning credit benefits program", "includes cleaning credit benefit program", "free cleaning credit benefit program", "cleaning credit benefit available", "cleaning credit benefits available", "our cleaning credit benefit", "with cleaning credit benefit", "cleaning credit\u2013benefit", "cleaning credit benefit for employees", "cleaning credit benefits for employees", "cleaning credit benefit for staff", "cleaning credit benefits for staff", "cleaning credit benefit for all staff", "cleaning credit benefits for all staff", "cleaning\u2014credit benefit", "cleaning credit\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cleaning\u2014credit benefits", "cleaning credit\u2014benefits", "cleaning\u2013credit benefits", "cleaning credit\u2013benefits", "cleaning credit-benefits", "cleaning-credit-benefits", "cleaning credit-benefits program", "cleaning-credit benefits program", "cleaning credit benefit for all employees", "cleaning credit benefits for all employees", "cleaning-credit benefit program", "cleaning-credit benefit plan", "cleaning-credit benefits plan", "cleaning credit benefit programs", "cleaning credit benefits programs", "cleaning credit benefits-program", "cleaning\u2013credit benefit program", "cleaning\u2014credit benefit program", "a cleaning credit benefit program", "the cleaning credit benefit program", "a cleaning credit benefits program", "cleaning\u2013credit\u2013benefit", "cleaning\u2013credit\u2013benefits", "cleaning\u2014credit\u2014benefit", "cleaning credit benefit for team", "cleaning credit benefits for team", "cleaning credit benefit for the team", "cleaning credit benefits for the team", "including cleaning credit benefit", "including cleaning credit benefits", "includes a cleaning credit benefit", "includes the cleaning credit benefit", "including a cleaning credit benefit", "including the cleaning credit benefit", "your cleaning credit benefit", "cleaning credit benefit packages", "cleaning credit benefit plans", "cleaning credit benefits packages", "cleaning credit benefits plans", "cleaning credit benefit for everyone", "cleaning credit benefits for everyone", "cleaning credit benefit for members", "cleaning credit benefit for workers", "cleaning\u2014credit\u2014benefits", "cleaning credit benefit for team members", "cleaning credit benefit for colleagues", "cleaning credit benefits for colleagues", "cleaning credit benefit for teammates", "cleaning credit benefits for teammates", "cleaning credit benefits for workers", "cleaning credit benefit for all workers", "cleaning credit benefit for personnel", "cleaning credit benefits for personnel", "cleaning credit benefits for all workers", "cleaning credit benefits for all members", "cleaning credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cleaning credit benefit.").must).toEqual(onlySql);
  expect(post("cleaning  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
