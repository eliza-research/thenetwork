import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["antivirus software benefit", "antivirus software benefit program", "antivirus software provided benefit", "antivirus software allowance benefit", "antivirus software stipend benefit", "antivirus software coverage benefit", "antivirus software perk benefit program", "antivirus software benefit provided", "employee antivirus software benefit", "antivirus software benefits", "antivirus software benefit included", "antivirus-software benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["antivirus-software benefit program", "antivirus software benefit package", "includes antivirus software benefit", "free antivirus software benefit", "antivirus software benefit-program", "antivirus-software benefit-program", "antivirus software-benefit", "antivirus-software-benefit", "antivirus software-benefit program", "antivirus software benefit plan", "antivirus software benefit offered", "antivirus software benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("antivirus software benefit.").must).toEqual(onlySql);
  expect(post("antivirus  software benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
