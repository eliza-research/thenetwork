import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("what can I do by myself", () => {
  it("reads as the solo question, like on my own", () => {
    expect(memberQuestion("what can i do by myself?")).toEqual({ kind: "solo", namedNetwork: false });
    expect(memberQuestion("what should i do by myself?")).toEqual({ kind: "solo", namedNetwork: false });
  });
  it("keeps existing and unrelated readings", () => {
    expect(memberQuestion("what can i do on my own?")).toEqual({ kind: "solo", namedNetwork: false });
    expect(memberQuestion("what can i do with my friends?")).toBeUndefined();
  });
});
