import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["boat rental benefit", "boat rental benefit program", "boat rental provided benefit", "boat rental allowance benefit", "boat rental stipend benefit", "boat rental coverage benefit", "boat rental perk benefit program", "boat rental access benefit program", "boat rental benefit provided", "employee boat rental benefit", "boat rental benefit program provided", "boat rental benefits", "boat rental benefit included", "boat rental benefit package", "includes boat rental benefit", "free boat rental benefit", "boat rental benefit-program", "boat-rental benefit-program", "boat rental benefit plan", "boat rental benefit offered", "boat rental benefits program", "boat rental-benefit", "boat-rental benefit", "boat-rental-benefit", "boat rental-benefit program", "boat rental benefits package", "employee boat rental benefits", "boat rental benefits included", "boat-rental benefits", "boat rental benefits plan", "boat rental benefits offered", "includes boat rental benefits", "free boat rental benefits", "a boat rental benefit", "the boat rental benefit", "(boat rental benefit)", "boat rental benefit?", "boat rental benefit:", "boat rental benefits program provided", "boat\u2013rental benefit", "a boat rental benefits", "the boat rental benefits", "free boat rental benefits program", "includes boat rental benefit program", "free boat rental benefit program", "boat rental benefit available", "boat rental benefits available", "employee boat rental benefits program", "our boat rental benefit", "with boat rental benefit", "boat rental\u2013benefit", "boat rental benefit for employees", "boat rental benefits for employees", "boat rental benefit for all employees", "boat rental benefits for all employees", "boat rental benefit for staff", "boat rental benefits for staff", "boat rental benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["boat rental benefits for all staff", "boat\u2014rental benefit", "boat rental\u2014benefit", "boat\u2014rental benefits", "boat rental\u2014benefits", "boat\u2013rental benefits", "boat rental\u2013benefits", "boat rental-benefits", "boat-rental-benefits", "boat rental-benefits program", "boat-rental benefits program", "boat-rental benefit program", "boat-rental benefit plan", "boat-rental benefits plan", "boat rental benefit programs", "boat rental benefits programs", "boat rental benefits-program", "boat\u2013rental benefit program", "boat\u2014rental benefit program", "a boat rental benefit program", "the boat rental benefit program", "a boat rental benefits program", "boat\u2013rental\u2013benefit", "boat\u2013rental\u2013benefits", "boat\u2014rental\u2014benefit", "boat rental benefit for team", "boat rental benefits for team", "boat rental benefit for the team", "boat rental benefits for the team", "including boat rental benefit", "including boat rental benefits", "includes a boat rental benefit", "includes the boat rental benefit", "including a boat rental benefit", "including the boat rental benefit", "your boat rental benefit", "boat rental benefit packages", "boat rental benefit plans", "boat rental benefits packages", "boat rental benefits plans", "boat rental benefit for everyone", "boat rental benefits for everyone", "boat rental benefit for members", "boat rental benefit for workers", "boat\u2014rental\u2014benefits", "boat rental benefit for team members", "boat rental benefits for team members", "boat rental benefit for the team members", "boat rental benefit for all team members", "boat rental benefit for colleagues", "boat rental benefits for colleagues", "boat rental benefit for teammates", "boat rental benefits for teammates", "boat rental benefits for workers", "boat rental benefit for all workers", "boat rental benefit for personnel", "boat rental benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("boat rental benefit.").must).toEqual(onlySql);
  expect(post("boat  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
