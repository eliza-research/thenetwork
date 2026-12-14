import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["steam room benefit", "steam room benefit program", "steam room provided benefit", "steam room allowance benefit", "steam room stipend benefit", "steam room coverage benefit", "steam room perk benefit program", "steam room access benefit program", "steam room benefit provided", "employee steam room benefit", "steam room benefit program provided", "steam room benefits", "steam room benefit included", "steam room benefit package", "includes steam room benefit", "free steam room benefit", "steam room benefit-program", "steam-room benefit-program", "steam room benefit plan", "steam room benefit offered", "steam room benefits program", "steam room-benefit", "steam-room benefit", "steam-room-benefit", "steam room-benefit program", "steam room benefits package", "employee steam room benefits", "steam room benefits included", "steam-room benefits", "steam room benefits plan", "steam room benefits offered", "includes steam room benefits", "free steam room benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a steam room benefit", "the steam room benefit", "(steam room benefit)", "steam room benefit?", "steam room benefit:", "steam room benefits program provided", "steam\u2013room benefit", "a steam room benefits", "the steam room benefits", "free steam room benefits program", "includes steam room benefit program", "free steam room benefit program", "steam room benefit available", "steam room benefits available", "employee steam room benefits program", "our steam room benefit", "with steam room benefit", "steam room\u2013benefit", "steam room benefit for employees", "steam room benefits for employees", "steam room benefit for all employees", "steam room benefits for all employees", "steam room benefit for staff", "steam room benefits for staff", "steam room benefit for all staff", "steam room benefits for all staff", "steam\u2014room benefit", "steam room\u2014benefit", "steam\u2014room benefits", "steam room\u2014benefits", "steam\u2013room benefits", "steam room\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("steam room benefit.").must).toEqual(onlySql);
  expect(post("steam  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
