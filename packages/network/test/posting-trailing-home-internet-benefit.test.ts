import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["home internet benefit", "home internet benefit program", "home internet provided benefit", "home internet allowance benefit", "home internet stipend benefit", "home internet coverage benefit", "home internet perk benefit program", "home internet access benefit program", "home internet benefit provided", "employee home internet benefit", "home internet benefit program provided", "home internet benefits", "home internet benefit included", "home-internet benefit", "home-internet benefit program", "home internet benefit package", "includes home internet benefit", "free home internet benefit", "home internet benefit-program", "home-internet benefit-program", "home internet-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["home-internet-benefit", "home internet-benefit program", "home internet benefit plan", "home internet benefit offered", "home internet benefits program", "home internet benefits package", "employee home internet benefits", "home internet benefits included", "home-internet benefits", "home internet benefits plan", "home internet benefits offered", "includes home internet benefits", "free home internet benefits", "a home internet benefit", "the home internet benefit", "(home internet benefit)", "home internet benefit?", "home internet benefit:", "home internet benefits program provided", "home\u2013internet benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("home internet benefit.").must).toEqual(onlySql);
  expect(post("home  internet benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
