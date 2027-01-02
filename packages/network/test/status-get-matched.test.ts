import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("when will I get matched", () => {
  it("reads as the status question, like be matched / get a match", () => {
    expect(memberQuestion("when will i get matched?")).toEqual({
      kind: "status",
      namedNetwork: false,
    });
    expect(memberQuestion("when can i get matched?")).toEqual({
      kind: "status",
      namedNetwork: false,
    });
    expect(memberQuestion("when will i be introduced?")).toEqual({
      kind: "status",
      namedNetwork: false,
    });
  });

  it("keeps existing and unrelated readings", () => {
    expect(memberQuestion("when will i be matched?")).toEqual({
      kind: "status",
      namedNetwork: false,
    });
    expect(memberQuestion("when will you introduce me?")).toEqual({
      kind: "status",
      namedNetwork: false,
    });
    expect(memberQuestion("when will i get married?")).toBeUndefined();
  });
});
