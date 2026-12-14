import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["surf lessons benefit", "surf lessons benefit program", "surf lessons provided benefit", "surf lessons allowance benefit", "surf lessons stipend benefit", "surf lessons coverage benefit", "surf lessons perk benefit program", "surf lessons access benefit program", "surf lessons benefit provided", "employee surf lessons benefit", "surf lessons benefit program provided", "surf lessons benefits", "surf lessons benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["surf-lessons benefit", "surf-lessons benefit program", "surf lessons benefit package", "includes surf lessons benefit", "free surf lessons benefit", "surf lessons benefit-program", "surf-lessons benefit-program", "surf lessons-benefit", "surf-lessons-benefit", "surf lessons-benefit program", "surf lessons benefit plan", "surf lessons benefit offered", "surf lessons benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("surf lessons benefit.").must).toEqual(onlySql);
  expect(post("surf  lessons benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
