import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["phone upgrade benefit", "phone upgrade benefit program", "phone upgrade provided benefit", "phone upgrade allowance benefit", "phone upgrade stipend benefit", "phone upgrade coverage benefit", "phone upgrade perk benefit program", "phone upgrade access benefit program", "phone upgrade benefit provided", "employee phone upgrade benefit", "phone upgrade benefit program provided", "phone upgrade benefits", "phone upgrade benefit included", "phone upgrade benefit package", "includes phone upgrade benefit", "free phone upgrade benefit", "phone upgrade benefit-program", "phone-upgrade benefit-program", "phone upgrade benefit plan", "phone upgrade benefit offered", "phone upgrade benefits program", "phone upgrade-benefit", "phone-upgrade benefit", "phone-upgrade-benefit", "phone upgrade-benefit program", "phone upgrade benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee phone upgrade benefits", "phone upgrade benefits included", "phone-upgrade benefits", "phone upgrade benefits plan", "phone upgrade benefits offered", "includes phone upgrade benefits", "free phone upgrade benefits", "a phone upgrade benefit", "the phone upgrade benefit", "(phone upgrade benefit)", "phone upgrade benefit?", "phone upgrade benefit:", "phone upgrade benefits program provided", "phone\u2013upgrade benefit", "a phone upgrade benefits", "the phone upgrade benefits", "free phone upgrade benefits program", "includes phone upgrade benefit program", "free phone upgrade benefit program", "phone upgrade benefit available", "phone upgrade benefits available", "employee phone upgrade benefits program", "our phone upgrade benefit", "with phone upgrade benefit", "phone upgrade\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("phone upgrade benefit.").must).toEqual(onlySql);
  expect(post("phone  upgrade benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
