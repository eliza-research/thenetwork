import { describe, expect, it } from "vitest";
import { crewSessionHost } from "../src/plans.ts";

describe("crewSessionHost", () => {
  it("never names a rotation host who is not seated this session", () => {
    // a's turn, but a is not seated: the host must be an invited member.
    expect(crewSessionHost(["b", "c"], ["a", "b", "c"], 0)).toBe("b");
  });

  it("keeps the turn order when an earlier rotation host is absent", () => {
    // b's turn and b is seated, even though a (earlier in the rotation) is absent.
    // Indexing the rotation filtered to seated members (["b", "c"][1]) would wrongly pick c.
    expect(crewSessionHost(["b", "c"], ["a", "b", "c"], 1)).toBe("b");
    expect(crewSessionHost(["a", "c"], ["a", "b", "c"], 1)).toBe("c");
    expect(crewSessionHost(["a", "b", "c"], ["a", "b", "c"], 4)).toBe("b");
  });

  it("falls back to rotating among seated members when no rotation host is seated", () => {
    expect(crewSessionHost(["x", "y"], ["a", "b"], 1)).toBe("y");
    expect(crewSessionHost(["x", "y"], [], 0)).toBe("x");
    expect(crewSessionHost([], ["a"], 0)).toBeUndefined();
  });
});
