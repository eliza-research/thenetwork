import { describe, expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

const persona = (id: string, name: string) => ({ id: id as never, name });

describe("simulatedNameMatcher with a duplicated persona id", () => {
  test("the first row for an id wins and the duplicate name matches nobody", () => {
    const match = simulatedNameMatcher([persona("a", "Maya Chen"), persona("a", "Zoe Park"), persona("b", "Sam Lee")]);
    expect(match("Zoe")).toEqual([]);
    expect(match("Maya")).toEqual(["a"]);
    expect(match("Maya and Sam")).toEqual(["a", "b"]);
  });

  test("a blank first row does not claim the id", () => {
    const match = simulatedNameMatcher([persona("a", "  "), persona("a", "Maya Chen")]);
    expect(match("Maya")).toEqual(["a"]);
  });
});
