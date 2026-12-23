import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("is anyone else here", () => {
  it("reads as the roster question, like who else is here", () => {
    expect(memberQuestion("is anyone else here")).toEqual({ kind: "roster", namedNetwork: false });
    expect(memberQuestion("Is anybody else here?")).toEqual({ kind: "roster", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("who else is here")).toEqual({ kind: "roster", namedNetwork: false });
    expect(memberQuestion("is anyone else hungry")).toBeUndefined();
  });
});
