import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["laundry service benefit", "laundry service benefit program", "laundry service provided benefit", "laundry service allowance benefit", "laundry service stipend benefit", "laundry service coverage benefit", "laundry service perk benefit program", "laundry service access benefit program", "laundry service benefit provided", "employee laundry service benefit", "laundry service benefit program provided", "laundry service benefits", "laundry service benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["laundry-service benefit", "laundry-service benefit program", "laundry service benefit package", "includes laundry service benefit", "free laundry service benefit", "laundry service benefit-program", "laundry-service benefit-program", "laundry service-benefit", "laundry-service-benefit", "laundry service-benefit program", "laundry service benefit plan", "laundry service benefit offered", "laundry service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("laundry service benefit.").must).toEqual(onlySql);
  expect(post("laundry  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
