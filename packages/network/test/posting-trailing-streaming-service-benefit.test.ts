import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["streaming service benefit", "streaming service benefit program", "streaming service provided benefit", "streaming service allowance benefit", "streaming service stipend benefit", "streaming service coverage benefit", "streaming service perk benefit program", "streaming service access benefit program", "streaming service benefit provided", "employee streaming service benefit", "streaming service benefits", "streaming service benefit included", "streaming-service benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["streaming-service benefit program", "streaming service benefit package", "includes streaming service benefit", "free streaming service benefit", "streaming service benefit-program", "streaming-service benefit-program", "streaming service-benefit", "streaming-service-benefit", "streaming service-benefit program", "streaming service benefit plan", "streaming service benefit offered", "streaming service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("streaming service benefit.").must).toEqual(onlySql);
  expect(post("streaming  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
