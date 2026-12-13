import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing own-device clause is not a must-have skill", () => {
  for (const tail of ["smartphone required", "own smartphone required", "own vehicle required",
    "own car required", "own laptop required", "internet access required",
    "reliable internet required", "high-speed internet required"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing workspace clause is not a must-have skill", () => {
  for (const tail of ["quiet workspace", "dedicated workspace", "home office setup",
    "ergonomic setup provided", "quiet home office"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("device, internet and workspace skills survive", () => {
  expect(post("smartphone repair").must)
    .toEqual([...onlySql, { skill: "smartphone_repair", level: 2 }]);
  expect(post("internet marketing").must)
    .toEqual([...onlySql, { skill: "internet_marketing", level: 2 }]);
  expect(post("vehicle maintenance").must)
    .toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("workspace design").must)
    .toEqual([...onlySql, { skill: "workspace_design", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
