import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["board games benefit", "board games benefit program", "board games provided benefit", "board games allowance benefit", "board games stipend benefit", "board games coverage benefit", "board games perk benefit program", "board games access benefit program", "board games benefit provided", "employee board games benefit", "board games benefit program provided", "board games benefits", "board games benefit included", "board games benefit package", "includes board games benefit", "free board games benefit", "board games benefit-program", "board-games benefit-program", "board games benefit plan", "board games benefit offered", "board games benefits program", "board games-benefit", "board-games benefit", "board-games-benefit", "board games-benefit program", "board games benefits package", "employee board games benefits", "board games benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["board-games benefits", "board games benefits plan", "board games benefits offered", "includes board games benefits", "free board games benefits", "a board games benefit", "the board games benefit", "(board games benefit)", "board games benefit?", "board games benefit:", "board games benefits program provided", "board\u2013games benefit", "a board games benefits", "the board games benefits", "free board games benefits program", "includes board games benefit program", "free board games benefit program", "board games benefit available", "board games benefits available", "employee board games benefits program", "our board games benefit", "with board games benefit", "board games\u2013benefit", "board games benefit for employees", "board games benefits for employees", "board games benefit for all employees", "board games benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("board games benefit.").must).toEqual(onlySql);
  expect(post("board  games benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
