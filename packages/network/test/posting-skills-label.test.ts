import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, remote. ";

test("a Skills label reads as the must-have skills it lists", () => {
  expect(parsePosting(base + "Skills: SQL, Python").must).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
  expect(parsePosting(base + "Key skills: SQL").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting(base + "Core skills: SQL, dbt").must).toEqual([{ skill: "sql", level: 2 }, { skill: "dbt", level: 2 }]);
  expect(parsePosting(base + "Skills: SQL. Preferred: dbt")).toMatchObject({ must: [{ skill: "sql", level: 2 }], nice: ["dbt"] });
});

test("existing skill labels are unchanged", () => {
  expect(parsePosting(base + "Requirements: SQL").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting(base + "Preferred: dbt").nice).toEqual(["dbt"]);
  expect(parsePosting(base + "must have SQL").must).toEqual([{ skill: "sql", level: 2 }]);
});
