import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ski rental benefit", "ski rental benefit program", "ski rental provided benefit", "ski rental allowance benefit", "ski rental stipend benefit", "ski rental coverage benefit", "ski rental perk benefit program", "ski rental access benefit program", "ski rental benefit provided", "employee ski rental benefit", "ski rental benefit program provided", "ski rental benefits", "ski rental benefit included", "ski rental benefit package", "includes ski rental benefit", "free ski rental benefit", "ski rental benefit-program", "ski-rental benefit-program", "ski rental benefit plan", "ski rental benefit offered", "ski rental benefits program", "ski rental-benefit", "ski-rental benefit", "ski-rental-benefit", "ski rental-benefit program", "ski rental benefits package", "employee ski rental benefits", "ski rental benefits included", "ski-rental benefits", "ski rental benefits plan", "ski rental benefits offered", "includes ski rental benefits", "free ski rental benefits", "a ski rental benefit", "the ski rental benefit", "(ski rental benefit)", "ski rental benefit?", "ski rental benefit:", "ski rental benefits program provided", "ski\u2013rental benefit", "a ski rental benefits", "the ski rental benefits", "free ski rental benefits program", "includes ski rental benefit program", "free ski rental benefit program", "ski rental benefit available", "ski rental benefits available", "employee ski rental benefits program", "our ski rental benefit", "with ski rental benefit", "ski rental\u2013benefit", "ski rental benefit for employees", "ski rental benefits for employees", "ski rental benefit for all employees", "ski rental benefits for all employees", "ski rental benefit for staff", "ski rental benefits for staff", "ski rental benefit for all staff", "ski rental benefits for all workers", "ski rental benefits for all team members", "ski rental benefit for all colleagues", "ski rental benefits for all colleagues", "ski rental benefit for all teammates", "ski rental benefits for all teammates", "ski rental benefit for all personnel", "ski rental benefits for all personnel", "ski rental benefits for all members", "ski rental benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["ski rental benefits for all staff", "ski\u2014rental benefit", "ski rental\u2014benefit", "ski\u2014rental benefits", "ski rental\u2014benefits", "ski\u2013rental benefits", "ski rental\u2013benefits", "ski rental-benefits", "ski-rental-benefits", "ski rental-benefits program", "ski-rental benefits program", "ski-rental benefit program", "ski-rental benefit plan", "ski-rental benefits plan", "ski rental benefit programs", "ski rental benefits programs", "ski rental benefits-program", "ski\u2013rental benefit program", "ski\u2014rental benefit program", "a ski rental benefit program", "the ski rental benefit program", "a ski rental benefits program", "ski\u2013rental\u2013benefit", "ski\u2013rental\u2013benefits", "ski\u2014rental\u2014benefit", "ski rental benefit for team", "ski rental benefits for team", "ski rental benefit for the team", "ski rental benefits for the team", "including ski rental benefit", "including ski rental benefits", "includes a ski rental benefit", "includes the ski rental benefit", "including a ski rental benefit", "including the ski rental benefit", "your ski rental benefit", "ski rental benefit packages", "ski rental benefit plans", "ski rental benefits packages", "ski rental benefits plans", "ski rental benefit for everyone", "ski rental benefits for everyone", "ski rental benefit for members", "ski rental benefit for workers", "ski\u2014rental\u2014benefits", "ski rental benefit for team members", "ski rental benefits for team members", "ski rental benefit for the team members", "ski rental benefits for the team members", "ski rental benefit for all team members", "ski rental benefit for colleagues", "ski rental benefits for colleagues", "ski rental benefit for teammates", "ski rental benefits for teammates", "ski rental benefits for workers", "ski rental benefit for all workers", "ski rental benefit for personnel", "ski rental benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ski rental benefit.").must).toEqual(onlySql);
  expect(post("ski  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
