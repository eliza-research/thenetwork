import { describe, expect, test } from "vitest";
import { BUILTINS, LIST_HELPERS, OPERATORS } from "../../gen/print.ts";

describe("Quint operators/helpers/builtins", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (OPERATORS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (OPERATORS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (OPERATORS as Set<string>).clear()).toThrow(TypeError);
    expect(Object.isFrozen(LIST_HELPERS)).toBe(true);
    expect(Object.isFrozen(BUILTINS)).toBe(true);
  });
});
