import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["team outing benefit", "team outing benefit program", "team outing provided benefit", "team outing allowance benefit", "team outing stipend benefit", "team outing coverage benefit", "team outing perk benefit program", "team outing access benefit program", "team outing benefit provided", "employee team outing benefit", "team outing benefit program provided", "team outing benefits", "team outing benefit included", "team outing benefit package", "includes team outing benefit", "free team outing benefit", "team outing benefit-program", "team-outing benefit-program", "team outing benefit plan", "team outing benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["team outing benefits program", "team outing-benefit", "team-outing benefit", "team-outing-benefit", "team outing-benefit program", "team outing benefits package", "employee team outing benefits", "team outing benefits included", "team-outing benefits", "team outing benefits plan", "team outing benefits offered", "includes team outing benefits", "free team outing benefits", "a team outing benefit", "the team outing benefit", "(team outing benefit)", "team outing benefit?", "team outing benefit:", "team outing benefits program provided", "team\u2013outing benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("team outing benefit.").must).toEqual(onlySql);
  expect(post("team  outing benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
