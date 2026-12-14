import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vpn service benefit", "vpn service benefit program", "vpn service provided benefit", "vpn service allowance benefit", "vpn service stipend benefit", "vpn service coverage benefit", "vpn service perk benefit program", "vpn service access benefit program", "vpn service benefit provided", "employee vpn service benefit", "vpn service benefit program provided", "vpn service benefits", "vpn service benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vpn-service benefit", "vpn-service benefit program", "vpn service benefit package", "includes vpn service benefit", "free vpn service benefit", "vpn service benefit-program", "vpn-service benefit-program", "vpn service-benefit", "vpn-service-benefit", "vpn service-benefit program", "vpn service benefit plan", "vpn service benefit offered", "vpn service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vpn service benefit.").must).toEqual(onlySql);
  expect(post("vpn  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
