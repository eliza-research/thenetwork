import { describe, expect, test } from "vitest";
import { capitalConfigProblems } from "../src/config.ts";

describe("capital-config-problems-missing", () => {
  test("capital-config-problems-missing", () => {
    expect(capitalConfigProblems({} as never).length).toBeGreaterThan(0);
    expect(capitalConfigProblems(null as never).length).toBeGreaterThan(0);
  });
});
