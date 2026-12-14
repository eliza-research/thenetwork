import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["paddle rental benefit", "paddle rental benefit program", "paddle rental provided benefit", "paddle rental allowance benefit", "paddle rental stipend benefit", "paddle rental coverage benefit", "paddle rental perk benefit program", "paddle rental access benefit program", "paddle rental benefit provided", "employee paddle rental benefit", "paddle rental benefit program provided", "paddle rental benefits", "paddle rental benefit included", "paddle rental benefit package", "includes paddle rental benefit", "free paddle rental benefit", "paddle rental benefit-program", "paddle-rental benefit-program", "paddle rental benefit plan", "paddle rental benefit offered", "paddle rental benefits program", "paddle rental-benefit", "paddle-rental benefit", "paddle-rental-benefit", "paddle rental-benefit program", "paddle rental benefits package", "employee paddle rental benefits", "paddle rental benefits included", "paddle-rental benefits", "paddle rental benefits plan", "paddle rental benefits offered", "includes paddle rental benefits", "free paddle rental benefits", "a paddle rental benefit", "the paddle rental benefit", "(paddle rental benefit)", "paddle rental benefit?", "paddle rental benefit:", "paddle rental benefits program provided", "paddle\u2013rental benefit", "a paddle rental benefits", "the paddle rental benefits", "free paddle rental benefits program", "includes paddle rental benefit program", "free paddle rental benefit program", "paddle rental benefit available", "paddle rental benefits available", "employee paddle rental benefits program", "our paddle rental benefit", "with paddle rental benefit", "paddle rental\u2013benefit", "paddle rental benefit for employees", "paddle rental benefits for employees", "paddle rental benefit for all employees", "paddle rental benefits for all employees", "paddle rental benefit for staff", "paddle rental benefits for staff", "paddle rental benefit for all staff", "paddle rental benefits for all staff", "paddle\u2014rental benefit", "paddle rental\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["paddle\u2014rental benefits", "paddle rental\u2014benefits", "paddle\u2013rental benefits", "paddle rental\u2013benefits", "paddle rental-benefits", "paddle-rental-benefits", "paddle rental-benefits program", "paddle-rental benefits program", "paddle-rental benefit program", "paddle-rental benefit plan", "paddle-rental benefits plan", "paddle rental benefit programs", "paddle rental benefits programs", "paddle rental benefits-program", "paddle\u2013rental benefit program", "paddle\u2014rental benefit program", "a paddle rental benefit program", "the paddle rental benefit program", "a paddle rental benefits program", "paddle\u2013rental\u2013benefit", "paddle\u2013rental\u2013benefits", "paddle\u2014rental\u2014benefit", "paddle rental benefit for team", "paddle rental benefits for team", "paddle rental benefit for the team", "paddle rental benefits for the team", "including paddle rental benefit", "including paddle rental benefits", "includes a paddle rental benefit", "includes the paddle rental benefit", "including a paddle rental benefit", "including the paddle rental benefit", "your paddle rental benefit", "paddle rental benefit packages", "paddle rental benefit plans", "paddle rental benefits packages", "paddle rental benefits plans", "paddle rental benefit for everyone", "paddle rental benefits for everyone", "paddle rental benefit for members", "paddle rental benefit for workers", "paddle\u2014rental\u2014benefits", "paddle rental benefit for team members", "paddle rental benefits for team members", "paddle rental benefit for colleagues", "paddle rental benefits for colleagues", "paddle rental benefit for teammates", "paddle rental benefits for teammates", "paddle rental benefits for workers", "paddle rental benefit for all workers", "paddle rental benefit for personnel", "paddle rental benefits for personnel", "paddle rental benefits for all workers", "paddle rental benefit for all colleagues", "paddle rental benefit for all teammates", "paddle rental benefits for all teammates", "paddle rental benefit for all personnel", "paddle rental benefits for all personnel", "paddle rental benefits for all members", "paddle rental benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("paddle rental benefit.").must).toEqual(onlySql);
  expect(post("paddle  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
