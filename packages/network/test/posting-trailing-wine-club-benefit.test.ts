import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wine club benefit", "wine club benefit program", "wine club provided benefit", "wine club allowance benefit", "wine club stipend benefit", "wine club coverage benefit", "wine club perk benefit program", "wine club access benefit program", "wine club benefit provided", "employee wine club benefit", "wine club benefit program provided", "wine club benefits", "wine club benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["wine-club benefit", "wine-club benefit program", "wine club benefit package", "includes wine club benefit", "free wine club benefit", "wine club benefit-program", "wine-club benefit-program", "wine club-benefit", "wine-club-benefit", "wine club-benefit program", "wine club benefit plan", "wine club benefit offered", "wine club benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wine club benefit.").must).toEqual(onlySql);
  expect(post("wine  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
