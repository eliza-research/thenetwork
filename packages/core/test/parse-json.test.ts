import { describe, expect, test } from "vitest";
import { parseJson } from "../src/llm.ts";

describe("parseJson think blocks", () => {
  test("drops a closed think block and returns the answer after it", () => {
    expect(parseJson('<think>{"draft":true}</think>{"ok":true}')).toEqual({ ok: true });
  });

  test("does not return draft JSON from an unclosed think block", () => {
    expect(() => parseJson('<think>{"draft":true}')).toThrowError(expect.objectContaining({ code: "no_json" }));
    expect(() => parseJson('<think>reasoning {"draft":true} more reasoning')).toThrowError(
      expect.objectContaining({ code: "no_json" }),
    );
  });

  test("keeps an answer before a trailing unclosed think block", () => {
    expect(parseJson('{"ok":true}<think>{"draft":true}')).toEqual({ ok: true });
  });

  test("a fenced json block still wins", () => {
    expect(parseJson('```json\n{"ok":true}\n```')).toEqual({ ok: true });
  });
});
