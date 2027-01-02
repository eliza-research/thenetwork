import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("tell me about the network", () => {
  it("reads as the about question, like what is the network", () => {
    expect(memberQuestion("tell me about the network")).toEqual({ kind: "about", namedNetwork: true });
    expect(memberQuestion("Tell me about ntwrk.party!")).toEqual({ kind: "about", namedNetwork: true });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("what is the network")).toEqual({ kind: "about", namedNetwork: true });
    expect(memberQuestion("tell me about dating")).toEqual({ kind: "choice", namedNetwork: false });
    expect(memberQuestion("tell me about the party")).toBeUndefined();
  });
});
