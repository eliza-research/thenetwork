import { describe, expect, test } from "vitest";
import { threadUpdateBody } from "../service/thread-updates.ts";

const item = (summary: string) => ({ summary }) as never;

describe("threadUpdateBody", () => {
  test("a fractional remaining count reads as whole updates", () => {
    expect(threadUpdateBody([item("hi")], 2.9)).toContain("+2 more");
    expect(threadUpdateBody([item("hi")], NaN)).not.toContain("more");
  });
  test("the summary cap does not split a surrogate pair", () => {
    const body = threadUpdateBody([item("x".repeat(499) + "\u{1F600}tail")], 0);
    expect(body.endsWith("\u{1F600}")).toBe(true);
    expect(body).not.toContain("\uFFFD");
  });
});
