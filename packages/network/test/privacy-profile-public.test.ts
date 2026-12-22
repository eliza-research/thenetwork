import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("profile public privacy question", () => {
  it("reaches the privacy answer", () => {
    expect(memberQuestion("is my profile public?")).toEqual({ kind: "privacy", namedNetwork: false });
    expect(memberQuestion("is my profile private?")).toEqual({ kind: "privacy", namedNetwork: false });
    expect(memberQuestion("is my number public?")).toEqual({ kind: "privacy", namedNetwork: false });
    expect(memberQuestion("will other members see my number?")).toEqual({ kind: "privacy", namedNetwork: false });
    expect(memberQuestion("will people see my profile?")).toEqual({ kind: "privacy", namedNetwork: false });
  });

  it("keeps existing and unrelated readings", () => {
    expect(memberQuestion("can people see my profile?")).toEqual({ kind: "privacy", namedNetwork: false });
    expect(memberQuestion("is my profile visible?")).toBeUndefined();
    expect(memberQuestion("is the event public?")).toBeUndefined();
  });
});
