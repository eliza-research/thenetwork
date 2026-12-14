import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["transport stipend benefit", "transport stipend benefit program", "transport stipend provided benefit", "transport stipend allowance benefit", "transport stipend stipend benefit", "transport stipend coverage benefit", "transport stipend perk benefit program", "transport stipend access benefit program", "transport stipend benefit provided", "employee transport stipend benefit", "transport stipend benefits", "transport stipend benefit included", "transport stipend benefit package", "includes transport stipend benefit", "free transport stipend benefit", "transport stipend benefit-program", "transport-stipend benefit-program", "transport stipend benefit plan", "transport stipend benefit offered", "transport stipend benefits program", "transport stipend-benefit", "transport-stipend benefit", "transport-stipend-benefit", "transport stipend-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["transport stipend benefits package", "employee transport stipend benefits", "transport stipend benefits included", "transport-stipend benefits", "transport stipend benefits plan", "transport stipend benefits offered", "includes transport stipend benefits", "free transport stipend benefits", "a transport stipend benefit", "the transport stipend benefit", "(transport stipend benefit)", "transport stipend benefit?", "transport stipend benefit:", "transport\u2013stipend benefit", "a transport stipend benefits", "the transport stipend benefits", "free transport stipend benefits program", "free transport stipend benefit program", "transport stipend benefit available", "transport stipend benefits available", "our transport stipend benefit", "with transport stipend benefit", "transport stipend\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("transport stipend benefit.").must).toEqual(onlySql);
  expect(post("transport  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
