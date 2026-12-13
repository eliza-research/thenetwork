import { describe, expect, test } from "vitest";
import { parseJson } from "../src/llm.ts";

describe("parseJson reasoning blocks", () => {
  test("a reasoning or scratchpad draft does not win over the answer", () => {
    expect(parseJson('<reasoning>{"a":1}</reasoning> {"a":2}')).toEqual({ a: 2 });
    expect(parseJson('<scratchpad>{"a":1}</scratchpad> {"a":2}')).toEqual({ a: 2 });
    expect(parseJson('<think>{"a":1}</think> {"a":2}')).toEqual({ a: 2 });
  });
});
