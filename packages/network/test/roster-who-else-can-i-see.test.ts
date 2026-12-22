import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("who else can i see", () => {
  it("reads as the roster question, like who else is here", () => {
    expect(memberQuestion("who else can i see?")).toEqual({ kind: "roster", namedNetwork: false });
  });
  it("keeps existing and unrelated readings", () => {
    expect(memberQuestion("who can i see?")).toEqual({ kind: "roster", namedNetwork: false });
    expect(memberQuestion("who else is here?")).toEqual({ kind: "roster", namedNetwork: false });
    expect(memberQuestion("who else can i meet?")).toBeUndefined();
  });
});
