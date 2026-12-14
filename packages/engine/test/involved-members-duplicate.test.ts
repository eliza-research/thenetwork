import { describe, expect, test } from "vitest";
import { involvedMembers } from "../src/filters.ts";

describe("involvedMembers", () => {
  test("a member named in two roles is involved once", () => {
    expect(involvedMembers({ participants: ["a", "b"], alternates: ["b", "c"], via: "a" })).toEqual(["a", "b", "c"]);
    expect(involvedMembers({ participants: ["a", "a"], alternates: ["a"], via: "a" })).toEqual(["a"]);
  });

  test("distinct members keep their order", () => {
    expect(involvedMembers({ participants: ["b", "a"], alternates: ["c"], via: "d" })).toEqual(["b", "a", "c", "d"]);
    expect(involvedMembers({ participants: ["a"] })).toEqual(["a"]);
  });
});
