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

  test("preserves a literal opening think tag inside a JSON string", () => {
    expect(parseJson('{"text":"The <think> tag starts a reasoning block."}'))
      .toEqual({ text: "The <think> tag starts a reasoning block." });
  });

  test("preserves literal think tags inside JSON strings", () => {
    expect(parseJson('{"text":"use <think> and </think> tags"}')).toEqual({ text: "use <think> and </think> tags" });
    expect(parseJson('[{"text":"a \\" <think> b"}]')).toEqual([{ text: 'a " <think> b' }]);
    expect(parseJson('<think>{"draft":true}</think>{"text":"<think>"}')).toEqual({ text: "<think>" });
    expect(parseJson('{"text":"<think>"}<think>{"draft":true}')).toEqual({ text: "<think>" });
  });

  test("a fenced json block still wins", () => {
    expect(parseJson('```json\n{"ok":true}\n```')).toEqual({ ok: true });
  });

  test("a fenced json block inside a think block is draft, not the answer", () => {
    expect(parseJson('<think>```json\n{"draft":true}\n```</think>{"ok":true}')).toEqual({ ok: true });
    expect(() => parseJson('<think>```json\n{"draft":true}\n```')).toThrowError(
      expect.objectContaining({ code: "no_json" }),
    );
    expect(parseJson('<think>```json\n{"draft":true}\n```</think>```json\n{"ok":true}\n```')).toEqual({ ok: true });
  });
});
