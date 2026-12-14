import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("C++, C# and F# posting skills stay distinct from C and F", () => {
  expect(parsePosting("We're hiring an engineer, $150k-$180k, remote. Must have: C++, Python").must).toEqual([
    { skill: "cpp", level: 2 },
    { skill: "python", level: 2 },
  ]);
  expect(parsePosting("We're hiring an engineer, $150k-$180k, remote. Must have: C#").must).toEqual([{ skill: "csharp", level: 2 }]);
  expect(parsePosting("We're hiring an engineer, $150k-$180k, remote. Nice to have: F#").nice).toEqual(["fsharp"]);
});

test("plain posting skills are unchanged", () => {
  expect(parsePosting("We're hiring an engineer, $150k-$180k, remote. Must have: C, SQL").must).toEqual([
    { skill: "c", level: 2 },
    { skill: "sql", level: 2 },
  ]);
});
