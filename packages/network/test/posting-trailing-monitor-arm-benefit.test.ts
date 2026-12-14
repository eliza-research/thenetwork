import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["monitor arm benefit", "monitor arm benefit program", "monitor arm provided benefit", "monitor arm allowance benefit", "monitor arm stipend benefit", "monitor arm coverage benefit", "monitor arm perk benefit program", "monitor arm access benefit program", "monitor arm benefit provided", "employee monitor arm benefit", "monitor arm benefit program provided", "monitor arm benefits", "monitor arm benefit included", "monitor arm benefit package", "includes monitor arm benefit", "free monitor arm benefit", "monitor arm benefit-program", "monitor-arm benefit-program", "monitor arm benefit plan", "monitor arm benefit offered", "monitor arm benefits program", "monitor arm-benefit", "monitor-arm benefit", "monitor-arm-benefit", "monitor arm-benefit program", "monitor arm benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee monitor arm benefits", "monitor arm benefits included", "monitor-arm benefits", "monitor arm benefits plan", "monitor arm benefits offered", "includes monitor arm benefits", "free monitor arm benefits", "a monitor arm benefit", "the monitor arm benefit", "(monitor arm benefit)", "monitor arm benefit?", "monitor arm benefit:", "monitor arm benefits program provided", "monitor\u2013arm benefit", "a monitor arm benefits", "the monitor arm benefits", "free monitor arm benefits program", "includes monitor arm benefit program", "free monitor arm benefit program", "monitor arm benefit available", "monitor arm benefits available", "employee monitor arm benefits program", "our monitor arm benefit", "with monitor arm benefit", "monitor arm\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("monitor arm benefit.").must).toEqual(onlySql);
  expect(post("monitor  arm benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
