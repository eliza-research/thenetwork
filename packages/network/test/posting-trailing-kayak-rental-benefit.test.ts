import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["kayak rental benefit", "kayak rental benefit program", "kayak rental provided benefit", "kayak rental allowance benefit", "kayak rental stipend benefit", "kayak rental coverage benefit", "kayak rental perk benefit program", "kayak rental access benefit program", "kayak rental benefit provided", "employee kayak rental benefit", "kayak rental benefit program provided", "kayak rental benefits", "kayak rental benefit included", "kayak rental benefit package", "includes kayak rental benefit", "free kayak rental benefit", "kayak rental benefit-program", "kayak-rental benefit-program", "kayak rental benefit plan", "kayak rental benefit offered", "kayak rental benefits program", "kayak rental-benefit", "kayak-rental benefit", "kayak-rental-benefit", "kayak rental-benefit program", "kayak rental benefits package", "employee kayak rental benefits", "kayak rental benefits included", "kayak-rental benefits", "kayak rental benefits plan", "kayak rental benefits offered", "includes kayak rental benefits", "free kayak rental benefits", "a kayak rental benefit", "the kayak rental benefit", "(kayak rental benefit)", "kayak rental benefit?", "kayak rental benefit:", "kayak rental benefits program provided", "kayak\u2013rental benefit", "a kayak rental benefits", "the kayak rental benefits", "free kayak rental benefits program", "includes kayak rental benefit program", "free kayak rental benefit program", "kayak rental benefit available", "kayak rental benefits available", "employee kayak rental benefits program", "our kayak rental benefit", "with kayak rental benefit", "kayak rental\u2013benefit", "kayak rental benefit for employees", "kayak rental benefits for employees", "kayak rental benefit for all employees", "kayak rental benefits for all employees", "kayak rental benefit for staff", "kayak rental benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["kayak rental benefit for all staff", "kayak rental benefits for all staff", "kayak\u2014rental benefit", "kayak rental\u2014benefit", "kayak\u2014rental benefits", "kayak rental\u2014benefits", "kayak\u2013rental benefits", "kayak rental\u2013benefits", "kayak rental-benefits", "kayak-rental-benefits", "kayak rental-benefits program", "kayak-rental benefits program", "kayak-rental benefit program", "kayak-rental benefit plan", "kayak-rental benefits plan", "kayak rental benefit programs", "kayak rental benefits programs", "kayak rental benefits-program", "kayak\u2013rental benefit program", "kayak\u2014rental benefit program", "a kayak rental benefit program", "the kayak rental benefit program", "a kayak rental benefits program", "kayak\u2013rental\u2013benefit", "kayak\u2013rental\u2013benefits", "kayak\u2014rental\u2014benefit", "kayak rental benefit for team", "kayak rental benefits for team", "kayak rental benefit for the team", "kayak rental benefits for the team", "including kayak rental benefit", "including kayak rental benefits", "includes a kayak rental benefit", "includes the kayak rental benefit", "including a kayak rental benefit", "including the kayak rental benefit", "your kayak rental benefit", "kayak rental benefit packages", "kayak rental benefit plans", "kayak rental benefits packages", "kayak rental benefits plans", "kayak rental benefit for everyone", "kayak rental benefits for everyone", "kayak rental benefit for members", "kayak rental benefit for workers", "kayak\u2014rental\u2014benefits", "kayak rental benefit for team members", "kayak rental benefits for team members", "kayak rental benefit for colleagues", "kayak rental benefits for colleagues", "kayak rental benefit for teammates", "kayak rental benefits for teammates", "kayak rental benefits for workers", "kayak rental benefit for all workers", "kayak rental benefit for personnel", "kayak rental benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("kayak rental benefit.").must).toEqual(onlySql);
  expect(post("kayak  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
