import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["software credit benefit", "software credit benefit program", "software credit provided benefit", "software credit allowance benefit", "software credit stipend benefit", "software credit coverage benefit", "software credit perk benefit program", "software credit access benefit program", "software credit benefit provided", "employee software credit benefit", "software credit benefit program provided", "software credit benefits", "software credit benefit included", "software credit benefit package", "includes software credit benefit", "free software credit benefit", "software credit benefit-program", "software-credit benefit-program", "software credit benefit plan", "software credit benefit offered", "software credit benefits program", "software credit-benefit", "software-credit benefit", "software-credit-benefit", "software credit-benefit program", "software credit benefits package", "employee software credit benefits", "software credit benefits included", "software-credit benefits", "software credit benefits plan", "software credit benefits offered", "includes software credit benefits", "free software credit benefits", "a software credit benefit", "the software credit benefit", "(software credit benefit)", "software credit benefit?", "software credit benefit:", "software\u2013credit benefit", "a software credit benefits", "the software credit benefits", "free software credit benefits program", "includes software credit benefit program", "free software credit benefit program", "software credit benefit available", "software credit benefits available", "our software credit benefit", "with software credit benefit", "software credit\u2013benefit", "software credit benefit for employees", "software credit benefits for employees", "software credit benefit for team members", "software credit benefit for colleagues", "software credit benefits for colleagues", "software credit benefit for teammates", "software credit benefits for teammates", "software credit benefits for workers", "software credit benefit for all workers", "software credit benefit for personnel", "software credit benefits for personnel", "software credit benefits for all workers", "software credit benefits for all members", "software credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["software credit benefit for staff", "software credit benefits for staff", "software credit benefit for all staff", "software credit benefits for all staff", "software\u2014credit benefit", "software credit\u2014benefit", "software\u2014credit benefits", "software credit\u2014benefits", "software\u2013credit benefits", "software credit\u2013benefits", "software credit-benefits", "software-credit-benefits", "software credit-benefits program", "software-credit benefits program", "software credit benefit for all employees", "software credit benefits for all employees", "software-credit benefit program", "software-credit benefit plan", "software-credit benefits plan", "software credit benefit programs", "software credit benefits programs", "software credit benefits-program", "software\u2013credit benefit program", "software\u2014credit benefit program", "a software credit benefit program", "the software credit benefit program", "a software credit benefits program", "software\u2013credit\u2013benefit", "software\u2013credit\u2013benefits", "software\u2014credit\u2014benefit", "software credit benefit for team", "software credit benefits for team", "software credit benefit for the team", "software credit benefits for the team", "including software credit benefit", "including software credit benefits", "includes a software credit benefit", "includes the software credit benefit", "including a software credit benefit", "including the software credit benefit", "your software credit benefit", "software credit benefit packages", "software credit benefit plans", "software credit benefits packages", "software credit benefits plans", "software credit benefit for everyone", "software credit benefits for everyone", "software credit benefit for members", "software credit benefit for workers", "software\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("software credit benefit.").must).toEqual(onlySql);
  expect(post("software  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
