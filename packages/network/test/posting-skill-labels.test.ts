import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("requirements and qualifications labels read as must skills", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote. Requirements: SQL, Python").must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "python", level: 2 },
  ]);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote. Qualifications: SQL").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("preferred labels read as nice skills", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote. Preferred: dbt, Looker").nice).toEqual(["dbt", "looker"]);
  const preferred = parsePosting("We're hiring a data analyst, $90k-$120k, remote. Preferred qualifications: dbt");
  expect(preferred.nice).toEqual(["dbt"]);
  expect(preferred.must).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote. Requirements: SQL; Preferred: dbt")).toMatchObject({
    must: [{ skill: "sql", level: 2 }],
    nice: ["dbt"],
  });
});

test("existing labels and prose are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote. Must have: SQL").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote. Nice to have: dbt").nice).toEqual(["dbt"]);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote. The requirements are strict").must).toBeUndefined();
});

test("preferred and required skills stay separate in either order", () => {
  for (const labels of ["Preferred qualifications: dbt, Requirements: SQL", "Requirements: SQL, Preferred qualifications: dbt", "Nice to have: dbt Must have: SQL"]) {
    expect(parsePosting("Hiring a data analyst, remote. " + labels)).toMatchObject({
      must: [{ skill: "sql", level: 2 }],
      nice: ["dbt"],
    });
  }
});
