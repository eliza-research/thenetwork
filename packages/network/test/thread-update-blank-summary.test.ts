import { describe, expect, test } from "vitest";
import { threadUpdateBody } from "../service/thread-updates.ts";

const item = (summary: string) => ({ summary }) as never;

describe("thread update blank summary", () => {
  test("blank summaries are dropped and a fractional remainder is floored", () => {
    expect(threadUpdateBody([item("  "), item("Real update")], 0)).toBe("Real update");
    expect(threadUpdateBody([item("Real update")], 1.5)).toContain("+1 more.");
    expect(threadUpdateBody([item("Real update")], 2)).toContain("+2 more.");
  });
});
