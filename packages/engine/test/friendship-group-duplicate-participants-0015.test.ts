import { describe, expect, test } from "vitest";
import { FRIENDSHIP_CANDIDATE_PRE_RULES } from "../src/packs/friendship/rules.ts";

const check = (kind: string, participants: string[]) =>
  FRIENDSHIP_CANDIDATE_PRE_RULES.find(r => r.id === "group_size")!.check(null as never, { kind, participants } as never);

describe("friendship group_size", () => {
  test("repeated participants do not pad a group to three", () => {
    expect(check("group", ["a", "a", "b"])).toBe("group_size");
    expect(check("group", ["a", "b", "c", "d", "e", "f", "f"])).toBe("group_size");
    expect(check("intro", ["a", "a"])).toBe("group_size");
  });

  test("distinct participants keep passing at the same sizes", () => {
    expect(check("group", ["a", "b", "c"])).toBeNull();
    expect(check("group", ["a", "b", "c", "d", "e", "f"])).toBeNull();
    expect(check("intro", ["a", "b"])).toBeNull();
  });
});
