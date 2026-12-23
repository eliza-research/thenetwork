import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("who's on the network", () => {
  it("reads as the roster question, like who is on the network", () => {
    expect(memberQuestion("who's on the network")).toEqual({ kind: "roster", namedNetwork: true });
    expect(memberQuestion("Who's in the network?")).toEqual({ kind: "roster", namedNetwork: true });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("who is on the network")).toEqual({ kind: "roster", namedNetwork: true });
    expect(memberQuestion("who's on the patio")).toBeUndefined();
  });
});
