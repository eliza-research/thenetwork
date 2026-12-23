import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("will you tell me when i get a match", () => {
  it("reads as the notification question, like will you text me", () => {
    expect(memberQuestion("will you tell me when i get a match")).toEqual({ kind: "notification", namedNetwork: false });
    expect(memberQuestion("Will you tell me if I have a match?")).toEqual({ kind: "notification", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("will you text me when i get a match")).toEqual({ kind: "notification", namedNetwork: false });
    expect(memberQuestion("will you tell me when i get a message")).toBeUndefined();
  });
});
