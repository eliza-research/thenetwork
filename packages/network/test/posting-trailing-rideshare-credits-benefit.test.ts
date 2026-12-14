import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rideshare credits benefit", "rideshare credits benefit program", "rideshare credits provided benefit", "rideshare credits allowance benefit", "rideshare credits stipend benefit", "rideshare credits coverage benefit", "rideshare credits perk benefit program", "rideshare credits access benefit program", "rideshare credits benefit provided", "employee rideshare credits benefit", "rideshare credits benefits", "rideshare credits benefit included", "rideshare credits benefit package", "includes rideshare credits benefit", "free rideshare credits benefit", "rideshare credits benefit-program", "rideshare-credits benefit-program", "rideshare credits benefit plan", "rideshare credits benefit offered", "rideshare credits benefits program", "rideshare credits-benefit", "rideshare-credits benefit", "rideshare-credits-benefit", "rideshare credits-benefit program", "rideshare credits benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee rideshare credits benefits", "rideshare credits benefits included", "rideshare-credits benefits", "rideshare credits benefits plan", "rideshare credits benefits offered", "includes rideshare credits benefits", "free rideshare credits benefits", "a rideshare credits benefit", "the rideshare credits benefit", "(rideshare credits benefit)", "rideshare credits benefit?", "rideshare credits benefit:", "rideshare\u2013credits benefit", "a rideshare credits benefits", "the rideshare credits benefits", "free rideshare credits benefits program", "free rideshare credits benefit program", "rideshare credits benefit available", "rideshare credits benefits available", "our rideshare credits benefit", "with rideshare credits benefit", "rideshare credits\u2013benefit", "rideshare credits benefit for employees", "rideshare credits benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rideshare credits benefit.").must).toEqual(onlySql);
  expect(post("rideshare  credits benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
