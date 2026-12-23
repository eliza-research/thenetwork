import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("what is this app", () => {
  it("reads as the about question, like what is this", () => {
    expect(memberQuestion("what is this app")).toEqual({ kind: "about", namedNetwork: false });
    expect(memberQuestion("What's this app?")).toEqual({ kind: "about", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("what is this")).toEqual({ kind: "about", namedNetwork: false });
    expect(memberQuestion("what is this app for")).toBeUndefined();
  });
});
