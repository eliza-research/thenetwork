import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["steam bath benefit", "steam bath benefit program", "steam bath provided benefit", "steam bath allowance benefit", "steam bath stipend benefit", "steam bath coverage benefit", "steam bath perk benefit program", "steam bath access benefit program", "steam bath benefit provided", "employee steam bath benefit", "steam bath benefit program provided", "steam bath benefits", "steam bath benefit included", "steam bath benefit package", "includes steam bath benefit", "free steam bath benefit", "steam bath benefit-program", "steam-bath benefit-program", "steam bath benefit plan", "steam bath benefit offered", "steam bath benefits program", "steam bath-benefit", "steam-bath benefit", "steam-bath-benefit", "steam bath-benefit program", "steam bath benefits package", "employee steam bath benefits", "steam bath benefits included", "steam-bath benefits", "steam bath benefits plan", "steam bath benefits offered", "includes steam bath benefits", "free steam bath benefits", "a steam bath benefit", "the steam bath benefit", "(steam bath benefit)", "steam bath benefit?", "steam bath benefit:", "steam bath benefits program provided", "steam\u2013bath benefit", "a steam bath benefits", "the steam bath benefits", "free steam bath benefits program", "includes steam bath benefit program", "free steam bath benefit program", "steam bath benefit available", "steam bath benefits available", "employee steam bath benefits program", "our steam bath benefit", "with steam bath benefit", "steam bath\u2013benefit", "steam bath benefit for employees", "steam bath benefits for employees", "steam bath benefit for all employees", "steam bath benefits for all employees", "steam bath benefit for staff", "steam bath benefits for staff", "steam bath benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["steam bath benefits for all staff", "steam\u2014bath benefit", "steam bath\u2014benefit", "steam\u2014bath benefits", "steam bath\u2014benefits", "steam\u2013bath benefits", "steam bath\u2013benefits", "steam bath-benefits", "steam-bath-benefits", "steam bath-benefits program", "steam-bath benefits program", "steam-bath benefit program", "steam-bath benefit plan", "steam-bath benefits plan", "steam bath benefit programs", "steam bath benefits programs", "steam bath benefits-program", "steam\u2013bath benefit program", "steam\u2014bath benefit program", "a steam bath benefit program", "the steam bath benefit program", "a steam bath benefits program", "steam\u2013bath\u2013benefit", "steam\u2013bath\u2013benefits", "steam\u2014bath\u2014benefit", "steam bath benefit for team", "steam bath benefits for team", "steam bath benefit for the team", "steam bath benefits for the team", "including steam bath benefit", "including steam bath benefits", "includes a steam bath benefit", "includes the steam bath benefit", "including a steam bath benefit", "including the steam bath benefit", "your steam bath benefit", "steam bath benefit packages", "steam bath benefit plans", "steam bath benefits packages", "steam bath benefits plans", "steam bath benefit for everyone", "steam bath benefits for everyone", "steam bath benefit for members", "steam bath benefit for workers", "steam\u2014bath\u2014benefits", "steam bath benefit for team members", "steam bath benefits for team members", "steam bath benefit for the team members", "steam bath benefits for the team members", "steam bath benefit for all team members", "steam bath benefit for colleagues", "steam bath benefits for colleagues", "steam bath benefit for teammates", "steam bath benefits for teammates", "steam bath benefits for workers", "steam bath benefit for all workers", "steam bath benefit for personnel", "steam bath benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("steam bath benefit.").must).toEqual(onlySql);
  expect(post("steam  bath benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
