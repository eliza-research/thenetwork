import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tailoring service benefit", "tailoring service benefit program", "tailoring service provided benefit", "tailoring service allowance benefit", "tailoring service stipend benefit", "tailoring service coverage benefit", "tailoring service perk benefit program", "tailoring service access benefit program", "tailoring service benefit provided", "employee tailoring service benefit", "tailoring service benefits", "tailoring service benefit included", "tailoring-service benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tailoring-service benefit program", "tailoring service benefit package", "includes tailoring service benefit", "free tailoring service benefit", "tailoring service benefit-program", "tailoring-service benefit-program", "tailoring service-benefit", "tailoring-service-benefit", "tailoring service-benefit program", "tailoring service benefit plan", "tailoring service benefit offered", "tailoring service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tailoring service benefit.").must).toEqual(onlySql);
  expect(post("tailoring  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
