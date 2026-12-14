import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["concierge service benefit", "concierge service benefit program", "concierge service provided benefit", "concierge service allowance benefit", "concierge service stipend benefit", "concierge service coverage benefit", "concierge service perk benefit program", "concierge service access benefit program", "concierge service benefit provided", "employee concierge service benefit", "concierge service benefits", "concierge service benefit included", "concierge-service benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["concierge-service benefit program", "concierge service benefit package", "includes concierge service benefit", "free concierge service benefit", "concierge service benefit-program", "concierge-service benefit-program", "concierge service-benefit", "concierge-service-benefit", "concierge service-benefit program", "concierge service benefit plan", "concierge service benefit offered", "concierge service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("concierge service benefit.").must).toEqual(onlySql);
  expect(post("concierge  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
