import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["van rental benefit", "van rental benefit program", "van rental provided benefit", "van rental allowance benefit", "van rental stipend benefit", "van rental coverage benefit", "van rental perk benefit program", "van rental access benefit program", "van rental benefit provided", "employee van rental benefit", "van rental benefit program provided", "van rental benefits", "van rental benefit included", "van rental benefit package", "includes van rental benefit", "free van rental benefit", "van rental benefit-program", "van-rental benefit-program", "van rental benefit plan", "van rental benefit offered", "van rental benefits program", "van rental-benefit", "van-rental benefit", "van-rental-benefit", "van rental-benefit program", "van rental benefits package", "employee van rental benefits", "van rental benefits included", "van-rental benefits", "van rental benefits plan", "van rental benefits offered", "includes van rental benefits", "free van rental benefits", "a van rental benefit", "the van rental benefit", "(van rental benefit)", "van rental benefit?", "van rental benefit:", "van rental benefits program provided", "van\u2013rental benefit", "a van rental benefits", "the van rental benefits", "free van rental benefits program", "includes van rental benefit program", "free van rental benefit program", "van rental benefit available", "van rental benefits available", "employee van rental benefits program", "our van rental benefit", "with van rental benefit", "van rental\u2013benefit", "van rental benefit for employees", "van rental benefits for employees", "van rental benefit for all employees", "van rental benefits for all employees", "van rental benefit for staff", "van rental benefits for staff", "van rental benefit for all staff", "van rental benefits for all staff", "van\u2014rental benefit", "van rental\u2014benefit", "van\u2014rental benefits", "van rental\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["van\u2013rental benefits", "van rental\u2013benefits", "van rental-benefits", "van-rental-benefits", "van rental-benefits program", "van-rental benefits program", "van-rental benefit program", "van-rental benefit plan", "van-rental benefits plan", "van rental benefit programs", "van rental benefits programs", "van rental benefits-program", "van\u2013rental benefit program", "van\u2014rental benefit program", "a van rental benefit program", "the van rental benefit program", "a van rental benefits program", "van\u2013rental\u2013benefit", "van\u2013rental\u2013benefits", "van\u2014rental\u2014benefit", "van rental benefit for team", "van rental benefits for team", "van rental benefit for the team", "van rental benefits for the team", "including van rental benefit", "including van rental benefits", "includes a van rental benefit", "includes the van rental benefit", "including a van rental benefit", "including the van rental benefit", "your van rental benefit", "van rental benefit packages", "van rental benefit plans", "van rental benefits packages", "van rental benefits plans", "van rental benefit for everyone", "van rental benefits for everyone", "van rental benefit for members", "van rental benefit for workers", "van\u2014rental\u2014benefits", "van rental benefit for team members", "van rental benefits for team members", "van rental benefit for the team members", "van rental benefits for the team members", "van rental benefit for all team members", "van rental benefit for colleagues", "van rental benefits for colleagues", "van rental benefit for teammates", "van rental benefits for teammates", "van rental benefits for workers", "van rental benefit for all workers", "van rental benefit for personnel", "van rental benefits for personnel", "van rental benefits for all workers", "van rental benefits for all team members", "van rental benefit for all colleagues", "van rental benefits for all colleagues", "van rental benefit for all teammates", "van rental benefits for all teammates", "van rental benefit for all personnel", "van rental benefits for all personnel", "van rental benefits for all members", "van rental benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("van rental benefit.").must).toEqual(onlySql);
  expect(post("van  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
