import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["trailer rental benefit", "trailer rental benefit program", "trailer rental provided benefit", "trailer rental allowance benefit", "trailer rental stipend benefit", "trailer rental coverage benefit", "trailer rental perk benefit program", "trailer rental access benefit program", "trailer rental benefit provided", "employee trailer rental benefit", "trailer rental benefit program provided", "trailer rental benefits", "trailer rental benefit included", "trailer rental benefit package", "includes trailer rental benefit", "free trailer rental benefit", "trailer rental benefit-program", "trailer-rental benefit-program", "trailer rental benefit plan", "trailer rental benefit offered", "trailer rental benefits program", "trailer rental-benefit", "trailer-rental benefit", "trailer-rental-benefit", "trailer rental-benefit program", "trailer rental benefits package", "employee trailer rental benefits", "trailer rental benefits included", "trailer-rental benefits", "trailer rental benefits plan", "trailer rental benefits offered", "includes trailer rental benefits", "free trailer rental benefits", "a trailer rental benefit", "the trailer rental benefit", "(trailer rental benefit)", "trailer rental benefit?", "trailer rental benefit:", "trailer rental benefits program provided", "trailer\u2013rental benefit", "a trailer rental benefits", "the trailer rental benefits", "free trailer rental benefits program", "includes trailer rental benefit program", "free trailer rental benefit program", "trailer rental benefit available", "trailer rental benefits available", "employee trailer rental benefits program", "our trailer rental benefit", "with trailer rental benefit", "trailer rental\u2013benefit", "trailer rental benefit for employees", "trailer rental benefits for employees", "trailer rental benefit for all employees", "trailer rental benefit for staff", "trailer rental benefits for staff", "trailer rental benefit for all staff", "trailer rental benefits for all staff", "trailer\u2014rental benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["trailer rental\u2014benefit", "trailer\u2014rental benefits", "trailer rental\u2014benefits", "trailer\u2013rental benefits", "trailer rental\u2013benefits", "trailer rental-benefits", "trailer-rental-benefits", "trailer rental-benefits program", "trailer-rental benefits program", "trailer rental benefits for all employees", "trailer-rental benefit program", "trailer-rental benefit plan", "trailer-rental benefits plan", "trailer rental benefit programs", "trailer rental benefits programs", "trailer rental benefits-program", "trailer\u2013rental benefit program", "trailer\u2014rental benefit program", "a trailer rental benefit program", "the trailer rental benefit program", "a trailer rental benefits program", "trailer\u2013rental\u2013benefit", "trailer\u2013rental\u2013benefits", "trailer\u2014rental\u2014benefit", "trailer rental benefit for team", "trailer rental benefits for team", "trailer rental benefit for the team", "trailer rental benefits for the team", "including trailer rental benefit", "including trailer rental benefits", "includes a trailer rental benefit", "includes the trailer rental benefit", "including a trailer rental benefit", "including the trailer rental benefit", "your trailer rental benefit", "trailer rental benefit packages", "trailer rental benefit plans", "trailer rental benefits packages", "trailer rental benefits plans", "trailer rental benefit for everyone", "trailer rental benefits for everyone", "trailer rental benefit for members", "trailer rental benefit for workers", "trailer\u2014rental\u2014benefits", "trailer rental benefit for team members", "trailer rental benefits for team members", "trailer rental benefit for colleagues", "trailer rental benefits for colleagues", "trailer rental benefit for teammates", "trailer rental benefits for teammates", "trailer rental benefits for workers", "trailer rental benefit for all workers", "trailer rental benefit for personnel", "trailer rental benefits for personnel", "trailer rental benefits for all workers", "trailer rental benefit for all teammates", "trailer rental benefit for all personnel", "trailer rental benefits for all members", "trailer rental benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("trailer rental benefit.").must).toEqual(onlySql);
  expect(post("trailer  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
