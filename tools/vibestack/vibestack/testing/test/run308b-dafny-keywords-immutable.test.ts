import { describe, expect, test } from "vitest";
import { DAFNY_KEYWORDS } from "../../gen/dafny.ts";

describe("Dafny keywords", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (DAFNY_KEYWORDS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (DAFNY_KEYWORDS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (DAFNY_KEYWORDS as Set<string>).clear()).toThrow(TypeError);
  });
});
