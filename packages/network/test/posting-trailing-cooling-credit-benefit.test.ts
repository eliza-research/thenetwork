import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cooling credit benefit", "cooling credit benefit program", "cooling credit provided benefit", "cooling credit allowance benefit", "cooling credit stipend benefit", "cooling credit coverage benefit", "cooling credit perk benefit program", "cooling credit access benefit program", "cooling credit benefit provided", "employee cooling credit benefit", "cooling credit benefit program provided", "cooling credit benefits", "cooling credit benefit included", "cooling credit benefit package", "includes cooling credit benefit", "free cooling credit benefit", "cooling credit benefit-program", "cooling-credit benefit-program", "cooling credit benefit plan", "cooling credit benefit offered", "cooling credit benefits program", "cooling credit-benefit", "cooling-credit benefit", "cooling-credit-benefit", "cooling credit-benefit program", "cooling credit benefits package", "employee cooling credit benefits", "cooling credit benefits included", "cooling-credit benefits", "cooling credit benefits plan", "cooling credit benefits offered", "includes cooling credit benefits", "free cooling credit benefits", "a cooling credit benefit", "the cooling credit benefit", "(cooling credit benefit)", "cooling credit benefit?", "cooling credit benefit:", "cooling credit benefits program provided", "cooling\u2013credit benefit", "a cooling credit benefits", "the cooling credit benefits", "free cooling credit benefits program", "includes cooling credit benefit program", "free cooling credit benefit program", "cooling credit benefit available", "cooling credit benefits available", "employee cooling credit benefits program", "our cooling credit benefit", "with cooling credit benefit", "cooling credit\u2013benefit", "cooling credit benefit for employees", "cooling credit benefits for employees", "cooling credit benefit for all employees", "cooling credit benefit for staff", "cooling credit benefits for staff", "cooling credit benefit for all staff", "cooling credit benefits for all staff", "cooling\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cooling credit\u2014benefit", "cooling\u2014credit benefits", "cooling credit\u2014benefits", "cooling\u2013credit benefits", "cooling credit\u2013benefits", "cooling credit-benefits", "cooling-credit-benefits", "cooling credit-benefits program", "cooling-credit benefits program", "cooling credit benefits for all employees", "cooling-credit benefit program", "cooling-credit benefit plan", "cooling-credit benefits plan", "cooling credit benefit programs", "cooling credit benefits programs", "cooling credit benefits-program", "cooling\u2013credit benefit program", "cooling\u2014credit benefit program", "a cooling credit benefit program", "the cooling credit benefit program", "a cooling credit benefits program", "cooling\u2013credit\u2013benefit", "cooling\u2013credit\u2013benefits", "cooling\u2014credit\u2014benefit", "cooling credit benefit for team", "cooling credit benefits for team", "cooling credit benefit for the team", "cooling credit benefits for the team", "including cooling credit benefit", "including cooling credit benefits", "includes a cooling credit benefit", "includes the cooling credit benefit", "including a cooling credit benefit", "including the cooling credit benefit", "your cooling credit benefit", "cooling credit benefit packages", "cooling credit benefit plans", "cooling credit benefits packages", "cooling credit benefits plans", "cooling credit benefit for everyone", "cooling credit benefits for everyone", "cooling credit benefit for members", "cooling credit benefit for workers", "cooling\u2014credit\u2014benefits", "cooling credit benefit for team members", "cooling credit benefits for team members", "cooling credit benefit for colleagues", "cooling credit benefits for colleagues", "cooling credit benefit for teammates", "cooling credit benefits for teammates", "cooling credit benefits for workers", "cooling credit benefit for all workers", "cooling credit benefit for personnel", "cooling credit benefits for personnel", "cooling credit benefits for all workers", "cooling credit benefit for all teammates", "cooling credit benefit for all personnel", "cooling credit benefits for all members", "cooling credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cooling credit benefit.").must).toEqual(onlySql);
  expect(post("cooling  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
