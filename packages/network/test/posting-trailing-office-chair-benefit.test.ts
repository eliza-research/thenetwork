import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["office chair benefit", "office chair benefit program", "office chair provided benefit", "office chair allowance benefit", "office chair stipend benefit", "office chair coverage benefit", "office chair perk benefit program", "office chair access benefit program", "office chair benefit provided", "employee office chair benefit", "office chair benefit program provided", "office chair benefits", "office chair benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["office-chair benefit", "office-chair benefit program", "office chair benefit package", "includes office chair benefit", "free office chair benefit", "office chair benefit-program", "office-chair benefit-program", "office chair-benefit", "office-chair-benefit", "office chair-benefit program", "office chair benefit plan", "office chair benefit offered", "office chair benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("office chair benefit.").must).toEqual(onlySql);
  expect(post("office  chair benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
