import { expect, test } from "vitest";
import { classifyYesNo, parseReply } from "../src/replies.ts";

test("a negated refusal verb is a yes, not the refusal it names", () => {
  for (const text of [
    "don't count me out",
    "do not count me out",
    "never count me out",
    "please don't count me out",
    "don't pass on this",
    "I won't pass on this",
    "never pass on a good time",
    "don't decline",
    "I won't decline",
    "never bail",
  ]) {
    expect(parseReply(text).answer, text).toBe("yes");
    expect(classifyYesNo(text), text).toBe("yes");
  }
});

test("the unnegated refusals still read as no", () => {
  for (const text of ["count me out", "pass on this", "I decline", "bail", "count me in"]) {
    expect(parseReply(text).answer, text).toBe(text === "count me in" ? "yes" : "no");
  }
});
