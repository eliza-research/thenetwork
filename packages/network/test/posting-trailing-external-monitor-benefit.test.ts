import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["external monitor benefit", "external monitor benefit program", "external monitor provided benefit", "external monitor allowance benefit", "external monitor stipend benefit", "external monitor coverage benefit", "external monitor perk benefit program", "external monitor access benefit program", "external monitor benefit provided", "employee external monitor benefit", "external monitor benefits", "external monitor benefit included", "external-monitor benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["external-monitor benefit program", "external monitor benefit package", "includes external monitor benefit", "free external monitor benefit", "external monitor benefit-program", "external-monitor benefit-program", "external monitor-benefit", "external-monitor-benefit", "external monitor-benefit program", "external monitor benefit plan", "external monitor benefit offered", "external monitor benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("external monitor benefit.").must).toEqual(onlySql);
  expect(post("external  monitor benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
