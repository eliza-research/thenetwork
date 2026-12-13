import { describe, expect, test } from "vitest";
import { parseJson } from "../src/llm.ts";

describe("parseJson fenced draft in think block", () => {
  test("the answer after the think block wins", () => {
    expect(parseJson('<think>```json\n{"a":1}\n```</think> {"a":2}')).toEqual({ a: 2 });
    expect(parseJson('```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(parseJson('<think>{"a":1}</think> {"a":2}')).toEqual({ a: 2 });
  });
});
