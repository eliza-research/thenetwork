import { expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

test("a three-part name abbreviates the surname, not the middle name", () => {
  const match = simulatedNameMatcher([
    { id: "watson" as never, name: "Mary Jane Watson" },
    { id: "smith" as never, name: "Mary Smith" },
    { id: "sam" as never, name: "Sam Chen" },
  ]);
  expect(match("Mary W. said hi")).toEqual(["watson"]);
  expect(match("Mary S. said hi")).toEqual(["smith"]);
  expect(match("Mary J. said hi")).toEqual([]);
  expect(match("Sam C. said hi")).toEqual(["sam"]);
});
