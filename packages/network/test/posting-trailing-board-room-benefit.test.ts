import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["board room benefit", "board room benefit program", "board room provided benefit", "board room allowance benefit", "board room stipend benefit", "board room coverage benefit", "board room perk benefit program", "board room access benefit program", "board room benefit provided", "employee board room benefit", "board room benefit program provided", "board room benefits", "board room benefit included", "board room benefit package", "includes board room benefit", "free board room benefit", "board room benefit-program", "board-room benefit-program", "board room benefit plan", "board room benefit offered", "board room benefits program", "board room-benefit", "board-room benefit", "board-room-benefit", "board room-benefit program", "board room benefits package", "employee board room benefits", "board room benefits included", "board-room benefits", "board room benefits plan", "board room benefits offered", "includes board room benefits", "free board room benefits", "a board room benefit", "the board room benefit", "(board room benefit)", "board room benefit?", "board room benefit:", "board room benefits program provided", "board\u2013room benefit", "a board room benefits", "the board room benefits", "free board room benefits program", "includes board room benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free board room benefit program", "board room benefit available", "board room benefits available", "employee board room benefits program", "our board room benefit", "with board room benefit", "board room\u2013benefit", "board room benefit for employees", "board room benefits for employees", "board room benefit for all employees", "board room benefits for all employees", "board room benefit for staff", "board room benefits for staff", "board room benefit for all staff", "board room benefits for all staff", "board\u2014room benefit", "board room\u2014benefit", "board\u2014room benefits", "board room\u2014benefits", "board\u2013room benefits", "board room\u2013benefits", "board room-benefits", "board-room-benefits", "board room-benefits program", "board-room benefits program", "board-room benefit program", "board-room benefit plan", "board-room benefits plan", "board room benefit programs", "board room benefits programs", "board room benefits-program", "board\u2013room benefit program", "board\u2014room benefit program", "a board room benefit program", "the board room benefit program", "a board room benefits program", "board\u2013room\u2013benefit", "board\u2013room\u2013benefits", "board\u2014room\u2014benefit", "board room benefit for team", "board room benefits for team", "board room benefit for the team", "board room benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("board room benefit.").must).toEqual(onlySql);
  expect(post("board  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
