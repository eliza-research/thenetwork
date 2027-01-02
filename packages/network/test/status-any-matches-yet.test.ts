import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("any matches yet", () => {
  it("reads as the match status question, like any matches", () => {
    expect(memberQuestion("any matches yet?")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("do i have any matches yet")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("any new matches yet")).toEqual({ kind: "status", namedNetwork: false });
  });
  it("keeps existing and other readings", () => {
    expect(memberQuestion("any matches")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("any matches for me")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("any matches yet for me")).toBeUndefined();
    expect(memberQuestion("any matches for my friend")).toBeUndefined();
  });
});
