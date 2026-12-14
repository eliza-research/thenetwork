import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["equipment rental benefit", "equipment rental benefit program", "equipment rental provided benefit", "equipment rental allowance benefit", "equipment rental stipend benefit", "equipment rental coverage benefit", "equipment rental perk benefit program", "equipment rental access benefit program", "equipment rental benefit provided", "employee equipment rental benefit", "equipment rental benefits", "equipment rental benefit included", "equipment rental benefit package", "includes equipment rental benefit", "free equipment rental benefit", "equipment rental benefit-program", "equipment-rental benefit-program", "equipment rental benefit plan", "equipment rental benefit offered", "equipment rental benefits program", "equipment rental-benefit", "equipment-rental benefit", "equipment-rental-benefit", "equipment rental-benefit program", "equipment rental benefits package", "employee equipment rental benefits", "equipment rental benefits included", "equipment-rental benefits", "equipment rental benefits plan", "equipment rental benefits offered", "includes equipment rental benefits", "free equipment rental benefits", "a equipment rental benefit", "the equipment rental benefit", "(equipment rental benefit)", "equipment rental benefit?", "equipment rental benefit:", "equipment\u2013rental benefit", "a equipment rental benefits", "the equipment rental benefits", "free equipment rental benefits program", "free equipment rental benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["equipment rental benefit available", "equipment rental benefits available", "our equipment rental benefit", "with equipment rental benefit", "equipment rental\u2013benefit", "equipment rental benefit for employees", "equipment rental benefits for employees", "equipment rental benefit for staff", "equipment rental benefits for staff", "equipment rental benefit for all staff", "equipment rental benefits for all staff", "equipment\u2014rental benefit", "equipment rental\u2014benefit", "equipment\u2014rental benefits", "equipment rental\u2014benefits", "equipment\u2013rental benefits", "equipment rental\u2013benefits", "equipment rental-benefits", "equipment-rental-benefits", "equipment rental-benefits program", "equipment-rental benefits program", "equipment rental benefit for all employees", "equipment rental benefits for all employees", "equipment-rental benefit program", "equipment-rental benefit plan", "equipment-rental benefits plan", "equipment rental benefit programs", "equipment rental benefits programs", "equipment rental benefits-program", "equipment\u2013rental benefit program", "equipment\u2014rental benefit program", "a equipment rental benefit program", "the equipment rental benefit program", "a equipment rental benefits program", "equipment\u2013rental\u2013benefit", "equipment\u2013rental\u2013benefits", "equipment\u2014rental\u2014benefit", "equipment rental benefit for team", "equipment rental benefits for team", "equipment rental benefit for the team", "equipment rental benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("equipment rental benefit.").must).toEqual(onlySql);
  expect(post("equipment  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
