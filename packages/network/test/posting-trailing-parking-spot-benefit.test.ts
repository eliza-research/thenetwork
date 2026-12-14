import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking spot benefit", "parking spot benefit program", "parking spot provided benefit", "parking spot allowance benefit", "parking spot stipend benefit", "parking spot coverage benefit", "parking spot perk benefit program", "parking spot access benefit program", "parking spot benefit provided", "employee parking spot benefit", "parking spot benefit program provided", "parking spot benefits", "parking spot benefit included", "parking spot benefit package", "includes parking spot benefit", "free parking spot benefit", "parking spot benefit-program", "parking-spot benefit-program", "parking spot benefit plan", "parking spot benefit offered", "parking spot benefits program", "parking spot-benefit", "parking-spot benefit", "parking-spot-benefit", "parking spot-benefit program", "parking spot benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee parking spot benefits", "parking spot benefits included", "parking-spot benefits", "parking spot benefits plan", "parking spot benefits offered", "includes parking spot benefits", "free parking spot benefits", "a parking spot benefit", "the parking spot benefit", "(parking spot benefit)", "parking spot benefit?", "parking spot benefit:", "parking spot benefits program provided", "parking\u2013spot benefit", "a parking spot benefits", "the parking spot benefits", "free parking spot benefits program", "includes parking spot benefit program", "free parking spot benefit program", "parking spot benefit available", "parking spot benefits available", "employee parking spot benefits program", "our parking spot benefit", "with parking spot benefit", "parking spot\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parking spot benefit.").must).toEqual(onlySql);
  expect(post("parking  spot benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
