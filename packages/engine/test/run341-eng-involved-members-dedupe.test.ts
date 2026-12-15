import { describe, expect, test } from "vitest";
import { involvedMembers } from "../src/filters.ts";

describe("eng-involved-members-dedupe", () => {
  test("eng-involved-members-dedupe", () => {
    expect(involvedMembers({ participants: ["a", "b"], alternates: ["b", "c"], via: "a" })).toEqual(["a", "b", "c"]);
    expect(involvedMembers({ participants: ["a"], alternates: [], via: "b" })).toEqual(["a", "b"]);
  });
});
