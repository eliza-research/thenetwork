import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["changing room benefit", "changing room benefit program", "changing room provided benefit", "changing room allowance benefit", "changing room stipend benefit", "changing room coverage benefit", "changing room perk benefit program", "changing room access benefit program", "changing room benefit provided", "employee changing room benefit", "changing room benefit program provided", "changing room benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["changing room benefit included", "changing-room benefit", "changing-room benefit program", "changing room benefit package", "includes changing room benefit", "free changing room benefit", "changing room benefit-program", "changing-room benefit-program", "changing room-benefit", "changing-room-benefit", "changing room-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("changing room benefit.").must).toEqual(onlySql);
  expect(post("changing  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
