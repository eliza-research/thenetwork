import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("text me when I get a match", () => {
  it("reads the imperative form as the notification request", () => {
    expect(memberQuestion("text me when i get a match")).toEqual({ kind: "notification", namedNetwork: false });
    expect(memberQuestion("let me know when i have a match")).toEqual({ kind: "notification", namedNetwork: false });
    expect(memberQuestion("notify me if i get a match")).toEqual({ kind: "notification", namedNetwork: false });
  });
  it("keeps existing and unrelated readings", () => {
    expect(memberQuestion("will you text me when i get a match?")).toEqual({ kind: "notification", namedNetwork: false });
    expect(memberQuestion("text me when you get home")).toBeUndefined();
  });
});
