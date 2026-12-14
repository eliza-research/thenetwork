import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cloud storage benefit", "cloud storage benefit program", "cloud storage provided benefit", "cloud storage allowance benefit", "cloud storage stipend benefit", "cloud storage coverage benefit", "cloud storage perk benefit program", "cloud storage access benefit program", "cloud storage benefit provided", "employee cloud storage benefit", "cloud storage benefit program provided", "cloud storage benefits", "cloud storage benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cloud-storage benefit", "cloud-storage benefit program", "cloud storage benefit package", "includes cloud storage benefit", "free cloud storage benefit", "cloud storage benefit-program", "cloud-storage benefit-program", "cloud storage-benefit", "cloud-storage-benefit", "cloud storage-benefit program", "cloud storage benefit plan", "cloud storage benefit offered", "cloud storage benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cloud storage benefit.").must).toEqual(onlySql);
  expect(post("cloud  storage benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
