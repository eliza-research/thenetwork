import { describe, expect, test } from "vitest";
import { parseJson } from "../src/llm.ts";

describe("parseJson fences and think blocks", () => {
  test("spaced fence and attributed think block", () => {
    expect(parseJson("``` json\n{\"a\": 1}\n```")).toEqual({ a: 1 });
    expect(parseJson('<think lang="en">{"a": 9}</think>{"a": 2}')).toEqual({ a: 2 });
    expect(parseJson("<think>draft</think>{\"a\": 3}")).toEqual({ a: 3 });
  });
});
