import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tire rotation benefit", "tire rotation benefit program", "tire rotation provided benefit", "tire rotation allowance benefit", "tire rotation stipend benefit", "tire rotation coverage benefit", "tire rotation perk benefit program", "tire rotation access benefit program", "tire rotation benefit provided", "employee tire rotation benefit", "tire rotation benefit program provided", "tire rotation benefits", "tire rotation benefit included", "tire rotation benefit package", "includes tire rotation benefit", "free tire rotation benefit", "tire rotation benefit-program", "tire-rotation benefit-program", "tire rotation benefit plan", "tire rotation benefit offered", "tire rotation benefits program", "tire rotation-benefit", "tire-rotation benefit", "tire-rotation-benefit", "tire rotation-benefit program", "tire rotation benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee tire rotation benefits", "tire rotation benefits included", "tire-rotation benefits", "tire rotation benefits plan", "tire rotation benefits offered", "includes tire rotation benefits", "free tire rotation benefits", "a tire rotation benefit", "the tire rotation benefit", "(tire rotation benefit)", "tire rotation benefit?", "tire rotation benefit:", "tire rotation benefits program provided", "tire\u2013rotation benefit", "a tire rotation benefits", "the tire rotation benefits", "free tire rotation benefits program", "includes tire rotation benefit program", "free tire rotation benefit program", "tire rotation benefit available", "tire rotation benefits available", "employee tire rotation benefits program", "our tire rotation benefit", "with tire rotation benefit", "tire rotation\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tire rotation benefit.").must).toEqual(onlySql);
  expect(post("tire  rotation benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
