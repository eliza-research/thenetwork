import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["kombucha tap benefit", "kombucha tap benefit program", "kombucha tap provided benefit", "kombucha tap allowance benefit", "kombucha tap stipend benefit", "kombucha tap coverage benefit", "kombucha tap perk benefit program", "kombucha tap access benefit program", "kombucha tap benefit provided", "employee kombucha tap benefit", "kombucha tap benefit program provided", "kombucha tap benefits", "kombucha tap benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["kombucha-tap benefit", "kombucha-tap benefit program", "kombucha tap benefit package", "includes kombucha tap benefit", "free kombucha tap benefit", "kombucha tap benefit-program", "kombucha-tap benefit-program", "kombucha tap-benefit", "kombucha-tap-benefit", "kombucha tap-benefit program", "kombucha tap benefit plan", "kombucha tap benefit offered", "kombucha tap benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("kombucha tap benefit.").must).toEqual(onlySql);
  expect(post("kombucha  tap benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
