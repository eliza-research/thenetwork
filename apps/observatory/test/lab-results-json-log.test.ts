import { describe, expect, test } from "vitest";
import { resultsOf } from "../src/lab.ts";

describe("resultsOf", () => {
  test("a JSON log line after the results does not hide them", () => {
    expect(resultsOf('{"results":[{"arm":"push_v2"}]}\n{"level":"info","msg":"done"}')?.results)
      .toEqual([{ arm: "push_v2" }]);
  });

  test("a scalar or a non-array results field is not the child's answer", () => {
    expect(resultsOf("42")).toBeUndefined();
    expect(resultsOf('{"results":"none"}')).toBeUndefined();
    expect(resultsOf('{"results":[{"arm":"consent"}]}')?.results).toEqual([{ arm: "consent" }]);
  });
});
