import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["charging credit benefit", "charging credit benefit program", "charging credit provided benefit", "charging credit allowance benefit", "charging credit stipend benefit", "charging credit coverage benefit", "charging credit perk benefit program", "charging credit access benefit program", "charging credit benefit provided", "employee charging credit benefit", "charging credit benefit program provided", "charging credit benefits", "charging credit benefit included", "charging credit benefit package", "includes charging credit benefit", "free charging credit benefit", "charging credit benefit-program", "charging-credit benefit-program", "charging credit benefit plan", "charging credit benefit offered", "charging credit benefits program", "charging credit-benefit", "charging-credit benefit", "charging-credit-benefit", "charging credit-benefit program", "charging credit benefits package", "employee charging credit benefits", "charging credit benefits included", "charging-credit benefits", "charging credit benefits plan", "charging credit benefits offered", "includes charging credit benefits", "free charging credit benefits", "a charging credit benefit", "the charging credit benefit", "(charging credit benefit)", "charging credit benefit?", "charging credit benefit:", "charging\u2013credit benefit", "a charging credit benefits", "the charging credit benefits", "free charging credit benefits program", "includes charging credit benefit program", "free charging credit benefit program", "charging credit benefit available", "charging credit benefits available", "our charging credit benefit", "with charging credit benefit", "charging credit\u2013benefit", "charging credit benefit for employees", "charging credit benefits for employees", "charging credit benefit for staff", "charging credit benefits for staff", "charging credit benefit for all staff", "charging credit benefits for all staff", "charging\u2014credit benefit", "charging credit\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["charging\u2014credit benefits", "charging credit\u2014benefits", "charging\u2013credit benefits", "charging credit\u2013benefits", "charging credit-benefits", "charging-credit-benefits", "charging credit-benefits program", "charging-credit benefits program", "charging credit benefit for all employees", "charging credit benefits for all employees", "charging-credit benefit program", "charging-credit benefit plan", "charging-credit benefits plan", "charging credit benefit programs", "charging credit benefits programs", "charging credit benefits-program", "charging\u2013credit benefit program", "charging\u2014credit benefit program", "a charging credit benefit program", "the charging credit benefit program", "a charging credit benefits program", "charging\u2013credit\u2013benefit", "charging\u2013credit\u2013benefits", "charging\u2014credit\u2014benefit", "charging credit benefit for team", "charging credit benefits for team", "charging credit benefit for the team", "charging credit benefits for the team", "including charging credit benefit", "including charging credit benefits", "includes a charging credit benefit", "includes the charging credit benefit", "including a charging credit benefit", "including the charging credit benefit", "your charging credit benefit", "charging credit benefit packages", "charging credit benefit plans", "charging credit benefits packages", "charging credit benefits plans", "charging credit benefit for everyone", "charging credit benefits for everyone", "charging credit benefit for members", "charging credit benefit for workers", "charging\u2014credit\u2014benefits", "charging credit benefit for team members", "charging credit benefit for colleagues", "charging credit benefits for colleagues", "charging credit benefit for teammates", "charging credit benefits for teammates", "charging credit benefits for workers", "charging credit benefit for all workers", "charging credit benefit for personnel", "charging credit benefits for personnel", "charging credit benefits for all workers", "charging credit benefits for all members", "charging credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("charging credit benefit.").must).toEqual(onlySql);
  expect(post("charging  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
