import { describe, expect, test } from "vitest";
import { involvedMembers } from "../src/filters.ts";
describe("involvedMembers deduplication", () => {
  test("each member is listed once, trimmed, in first-seen order", () => {
    expect(involvedMembers({ participants: ["a", " a ", "b"], alternates: ["b", " c ", "  "], via: "a" } as never)).toEqual(["a", "b", "c"]);
    expect(involvedMembers({ participants: ["x", "y"], alternates: [] } as never)).toEqual(["x", "y"]);
  });
});
