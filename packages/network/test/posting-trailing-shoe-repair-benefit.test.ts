import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["shoe repair benefit", "shoe repair benefit program", "shoe repair provided benefit", "shoe repair allowance benefit", "shoe repair stipend benefit", "shoe repair coverage benefit", "shoe repair perk benefit program", "shoe repair access benefit program", "shoe repair benefit provided", "employee shoe repair benefit", "shoe repair benefit program provided", "shoe repair benefits", "shoe repair benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["shoe-repair benefit", "shoe-repair benefit program", "shoe repair benefit package", "includes shoe repair benefit", "free shoe repair benefit", "shoe repair benefit-program", "shoe-repair benefit-program", "shoe repair-benefit", "shoe-repair-benefit", "shoe repair-benefit program", "shoe repair benefit plan", "shoe repair benefit offered", "shoe repair benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("shoe repair benefit.").must).toEqual(onlySql);
  expect(post("shoe  repair benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
