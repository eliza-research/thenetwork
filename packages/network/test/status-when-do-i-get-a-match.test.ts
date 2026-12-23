import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("when do i get a match", () => {
  it("reads as the status question, like when will i get a match", () => {
    expect(memberQuestion("when do i get a match")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("When do I get matched?")).toEqual({ kind: "status", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("when will i get a match")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("when do i get a message")).toBeUndefined();
  });
});
