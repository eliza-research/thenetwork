import { describe, expect, test } from "vitest";
import { parseMemberTagCommand } from "../service/service.ts";

describe("parseMemberTagCommand same-tag clauses", () => {
  test("the last clause for a tag wins over an earlier opposite clause", () => {
    expect(parseMemberTagCommand("into chess, not into chess")).toEqual({
      kind: "natural",
      add: [],
      remove: ["chess"],
    });
    expect(parseMemberTagCommand("not into chess, into chess")).toEqual({
      kind: "natural",
      add: ["chess"],
      remove: [],
    });
    expect(parseMemberTagCommand("into climbing, stopped climbing, into running")).toEqual({
      kind: "natural",
      add: ["running"],
      remove: ["climbing"],
    });
  });

  test("a repeated clause for the same tag is kept once", () => {
    expect(parseMemberTagCommand("into chess, into chess")).toEqual({
      kind: "natural",
      add: ["chess"],
      remove: [],
    });
  });
});
