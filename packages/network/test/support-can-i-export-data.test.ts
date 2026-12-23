import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("can i export my data", () => {
  it("reads as the support question, like how do i export my data", () => {
    expect(memberQuestion("can i export my data")).toEqual({ kind: "support", namedNetwork: false });
    expect(memberQuestion("Can I export my data?")).toEqual({ kind: "support", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("how do i export my data")).toEqual({ kind: "support", namedNetwork: false });
    expect(memberQuestion("can i get a copy of my data")).toEqual({ kind: "support", namedNetwork: false });
    expect(memberQuestion("can i export my photos")).toBeUndefined();
  });
});
