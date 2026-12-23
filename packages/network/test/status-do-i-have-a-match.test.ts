import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("do i have a match", () => {
  it("reads as the status question, like do i have any matches", () => {
    expect(memberQuestion("do i have a match")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("Do I have a new match?")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("do i have a match on the network")).toEqual({ kind: "status", namedNetwork: true });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("do i have any matches")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("do i have a message")).toBeUndefined();
  });
});
