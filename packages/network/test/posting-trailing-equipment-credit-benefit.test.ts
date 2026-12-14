import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["equipment credit benefit", "equipment credit benefit program", "equipment credit provided benefit", "equipment credit allowance benefit", "equipment credit stipend benefit", "equipment credit coverage benefit", "equipment credit perk benefit program", "equipment credit access benefit program", "equipment credit benefit provided", "employee equipment credit benefit", "equipment credit benefits", "equipment credit benefit included", "equipment credit benefit package", "includes equipment credit benefit", "free equipment credit benefit", "equipment credit benefit-program", "equipment-credit benefit-program", "equipment credit benefit plan", "equipment credit benefit offered", "equipment credit benefits program", "equipment credit-benefit", "equipment-credit benefit", "equipment-credit-benefit", "equipment credit-benefit program", "equipment credit benefits package", "employee equipment credit benefits", "equipment credit benefits included", "equipment-credit benefits", "equipment credit benefits plan", "equipment credit benefits offered", "includes equipment credit benefits", "free equipment credit benefits", "a equipment credit benefit", "the equipment credit benefit", "(equipment credit benefit)", "equipment credit benefit?", "equipment credit benefit:", "equipment\u2013credit benefit", "a equipment credit benefits", "the equipment credit benefits", "free equipment credit benefits program", "free equipment credit benefit program", "equipment credit benefit available", "equipment credit benefits available", "our equipment credit benefit", "with equipment credit benefit", "equipment credit\u2013benefit", "equipment credit benefit for employees", "equipment credit benefits for employees", "equipment credit benefit for staff", "equipment credit benefit for colleagues", "equipment credit benefits for colleagues", "equipment credit benefit for teammates", "equipment credit benefits for teammates", "equipment credit benefits for workers", "equipment credit benefit for all workers", "equipment credit benefit for personnel", "equipment credit benefits for personnel", "equipment credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["equipment credit benefits for staff", "equipment credit benefit for all staff", "equipment credit benefits for all staff", "equipment\u2014credit benefit", "equipment credit\u2014benefit", "equipment\u2014credit benefits", "equipment credit\u2014benefits", "equipment\u2013credit benefits", "equipment credit\u2013benefits", "equipment credit-benefits", "equipment-credit-benefits", "equipment credit-benefits program", "equipment-credit benefits program", "equipment credit benefit for all employees", "equipment credit benefits for all employees", "equipment-credit benefit program", "equipment-credit benefit plan", "equipment-credit benefits plan", "equipment credit benefit programs", "equipment credit benefits programs", "equipment credit benefits-program", "equipment\u2013credit benefit program", "equipment\u2014credit benefit program", "a equipment credit benefit program", "the equipment credit benefit program", "a equipment credit benefits program", "equipment\u2013credit\u2013benefit", "equipment\u2013credit\u2013benefits", "equipment\u2014credit\u2014benefit", "equipment credit benefit for team", "equipment credit benefits for team", "equipment credit benefit for the team", "equipment credit benefits for the team", "including equipment credit benefit", "including equipment credit benefits", "includes a equipment credit benefit", "includes the equipment credit benefit", "including a equipment credit benefit", "including the equipment credit benefit", "your equipment credit benefit", "equipment credit benefit packages", "equipment credit benefit plans", "equipment credit benefits packages", "equipment credit benefits plans", "equipment credit benefit for everyone", "equipment credit benefits for everyone", "equipment credit benefit for members", "equipment credit benefit for workers", "equipment\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("equipment credit benefit.").must).toEqual(onlySql);
  expect(post("equipment  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
