import { describe, expect, test } from "vitest";
import { parseMemberTagCommand } from "../service/service.ts";

describe("parseMemberTagCommand tag list page", () => {
  test("the word page reads like the bare page number", () => {
    expect(parseMemberTagCommand("my tags")).toEqual({ kind: "list" });
    expect(parseMemberTagCommand("my tags 2")).toEqual({ kind: "list", page: 2 });
    expect(parseMemberTagCommand("my tags page 2")).toEqual({ kind: "list", page: 2 });
    expect(parseMemberTagCommand("show my tags page 3")).toEqual({ kind: "list", page: 3 });
  });

  test("a bad page is still not the list command", () => {
    expect(parseMemberTagCommand("my tags page 0")).toBeUndefined();
    expect(parseMemberTagCommand("my tags page")).toBeUndefined();
  });
});
