import { describe, expect, test } from "vitest";
import { parseJson } from "../src/llm.ts";

describe("parseJson thinking block", () => {
  test("a thinking draft does not win over the answer", () => {
    expect(parseJson('<thinking>{"a":1}</thinking> {"a":2}')).toEqual({ a: 2 });
    expect(parseJson('<think>{"a":1}</think> {"a":2}')).toEqual({ a: 2 });
    expect(parseJson('{"a":2}')).toEqual({ a: 2 });
  });
});
