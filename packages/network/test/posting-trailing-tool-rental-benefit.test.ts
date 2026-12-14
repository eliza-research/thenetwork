import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tool rental benefit", "tool rental benefit program", "tool rental provided benefit", "tool rental allowance benefit", "tool rental stipend benefit", "tool rental coverage benefit", "tool rental perk benefit program", "tool rental access benefit program", "tool rental benefit provided", "employee tool rental benefit", "tool rental benefit program provided", "tool rental benefits", "tool rental benefit included", "tool rental benefit package", "includes tool rental benefit", "free tool rental benefit", "tool rental benefit-program", "tool-rental benefit-program", "tool rental benefit plan", "tool rental benefit offered", "tool rental benefits program", "tool rental-benefit", "tool-rental benefit", "tool-rental-benefit", "tool rental-benefit program", "tool rental benefits package", "employee tool rental benefits", "tool rental benefits included", "tool-rental benefits", "tool rental benefits plan", "tool rental benefits offered", "includes tool rental benefits", "free tool rental benefits", "a tool rental benefit", "the tool rental benefit", "(tool rental benefit)", "tool rental benefit?", "tool rental benefit:", "tool rental benefits program provided", "tool\u2013rental benefit", "a tool rental benefits", "the tool rental benefits", "free tool rental benefits program", "includes tool rental benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free tool rental benefit program", "tool rental benefit available", "tool rental benefits available", "employee tool rental benefits program", "our tool rental benefit", "with tool rental benefit", "tool rental\u2013benefit", "tool rental benefit for employees", "tool rental benefits for employees", "tool rental benefit for all employees", "tool rental benefits for all employees", "tool rental benefit for staff", "tool rental benefits for staff", "tool rental benefit for all staff", "tool rental benefits for all staff", "tool\u2014rental benefit", "tool rental\u2014benefit", "tool\u2014rental benefits", "tool rental\u2014benefits", "tool\u2013rental benefits", "tool rental\u2013benefits", "tool rental-benefits", "tool-rental-benefits", "tool rental-benefits program", "tool-rental benefits program", "tool-rental benefit program", "tool-rental benefit plan", "tool-rental benefits plan", "tool rental benefit programs", "tool rental benefits programs", "tool rental benefits-program", "tool\u2013rental benefit program", "tool\u2014rental benefit program", "a tool rental benefit program", "the tool rental benefit program", "a tool rental benefits program", "tool\u2013rental\u2013benefit", "tool\u2013rental\u2013benefits", "tool\u2014rental\u2014benefit", "tool rental benefit for team", "tool rental benefits for team", "tool rental benefit for the team", "tool rental benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tool rental benefit.").must).toEqual(onlySql);
  expect(post("tool  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
