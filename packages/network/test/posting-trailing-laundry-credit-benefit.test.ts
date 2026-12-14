import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["laundry credit benefit", "laundry credit benefit program", "laundry credit provided benefit", "laundry credit allowance benefit", "laundry credit stipend benefit", "laundry credit coverage benefit", "laundry credit perk benefit program", "laundry credit access benefit program", "laundry credit benefit provided", "employee laundry credit benefit", "laundry credit benefit program provided", "laundry credit benefits", "laundry credit benefit included", "laundry credit benefit package", "includes laundry credit benefit", "free laundry credit benefit", "laundry credit benefit-program", "laundry-credit benefit-program", "laundry credit benefit plan", "laundry credit benefit offered", "laundry credit benefits program", "laundry credit-benefit", "laundry-credit benefit", "laundry-credit-benefit", "laundry credit-benefit program", "laundry credit benefits package", "employee laundry credit benefits", "laundry credit benefits included", "laundry-credit benefits", "laundry credit benefits plan", "laundry credit benefits offered", "includes laundry credit benefits", "free laundry credit benefits", "a laundry credit benefit", "the laundry credit benefit", "(laundry credit benefit)", "laundry credit benefit?", "laundry credit benefit:", "laundry credit benefits program provided", "laundry\u2013credit benefit", "a laundry credit benefits", "the laundry credit benefits", "free laundry credit benefits program", "includes laundry credit benefit program", "free laundry credit benefit program", "laundry credit benefit available", "laundry credit benefits available", "employee laundry credit benefits program", "our laundry credit benefit", "with laundry credit benefit", "laundry credit\u2013benefit", "laundry credit benefit for employees", "laundry credit benefits for employees", "laundry credit benefit for all employees", "laundry credit benefit for staff", "laundry credit benefits for staff", "laundry credit benefit for all staff", "laundry credit benefits for all staff", "laundry\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["laundry credit\u2014benefit", "laundry\u2014credit benefits", "laundry credit\u2014benefits", "laundry\u2013credit benefits", "laundry credit\u2013benefits", "laundry credit-benefits", "laundry-credit-benefits", "laundry credit-benefits program", "laundry-credit benefits program", "laundry credit benefits for all employees", "laundry-credit benefit program", "laundry-credit benefit plan", "laundry-credit benefits plan", "laundry credit benefit programs", "laundry credit benefits programs", "laundry credit benefits-program", "laundry\u2013credit benefit program", "laundry\u2014credit benefit program", "a laundry credit benefit program", "the laundry credit benefit program", "a laundry credit benefits program", "laundry\u2013credit\u2013benefit", "laundry\u2013credit\u2013benefits", "laundry\u2014credit\u2014benefit", "laundry credit benefit for team", "laundry credit benefits for team", "laundry credit benefit for the team", "laundry credit benefits for the team", "including laundry credit benefit", "including laundry credit benefits", "includes a laundry credit benefit", "includes the laundry credit benefit", "including a laundry credit benefit", "including the laundry credit benefit", "your laundry credit benefit", "laundry credit benefit packages", "laundry credit benefit plans", "laundry credit benefits packages", "laundry credit benefits plans", "laundry credit benefit for everyone", "laundry credit benefits for everyone", "laundry credit benefit for members", "laundry credit benefit for workers", "laundry\u2014credit\u2014benefits", "laundry credit benefit for team members", "laundry credit benefits for team members", "laundry credit benefit for colleagues", "laundry credit benefits for colleagues", "laundry credit benefit for teammates", "laundry credit benefits for teammates", "laundry credit benefits for workers", "laundry credit benefit for all workers", "laundry credit benefit for personnel", "laundry credit benefits for personnel", "laundry credit benefits for all workers", "laundry credit benefit for all teammates", "laundry credit benefit for all personnel", "laundry credit benefits for all members", "laundry credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("laundry credit benefit.").must).toEqual(onlySql);
  expect(post("laundry  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
