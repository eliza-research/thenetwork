import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, remote. ";

test("required labels read as must skills", () => {
  expect(parsePosting(base + "Required: SQL, Python").must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "python", level: 2 },
  ]);
  expect(parsePosting(base + "Required skills: SQL").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting(base + "Required experience: SQL, Python").must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "python", level: 2 },
  ]);
});

test("bonus labels read as nice skills", () => {
  expect(parsePosting(base + "Bonus points: dbt, Looker").nice).toEqual(["dbt", "looker"]);
  expect(parsePosting(base + "Bonus skills: dbt").nice).toEqual(["dbt"]);
  expect(parsePosting(base + "Required: SQL; Bonus points: dbt")).toMatchObject({
    must: [{ skill: "sql", level: 2 }],
    nice: ["dbt"],
  });
});

test("existing labels and prose are unchanged", () => {
  expect(parsePosting(base + "Requirements: SQL").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting(base + "Preferred: dbt").nice).toEqual(["dbt"]);
  expect(parsePosting(base + "Required to travel weekly").must).toBeUndefined();
});

test("a plain Bonus: compensation line is not a skill label", () => {
  expect(parsePosting(base + "Required: SQL. Bonus: $10,000 signing")).toMatchObject({
    must: [{ skill: "sql", level: 2 }],
  });
  expect(parsePosting(base + "Required: SQL. Bonus: $10,000 signing").nice).toBeUndefined();
  expect(parsePosting(base + "Bonus: 15% annual target").nice).toBeUndefined();
  expect(parsePosting(base + "Bonus: equity and 401k match").nice).toBeUndefined();
  expect(parsePosting(base + "signing bonus: $10,000").nice).toBeUndefined();
});
