import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard spaced-out letters with wider whitespace", () => {
  const vocab = { privateVocab: ["divorce"] };
  const fact = { facts: ["going through a divorce"] };

  test.each([
    "she mentioned d i v o r c e yesterday",
    "she mentioned d  i  v  o  r  c  e yesterday",
    "she mentioned d\ti\tv\to\tr\tc\te yesterday",
    "she mentioned d\ni\nv\no\nr\nc\ne yesterday",
    "she mentioned d\r\ni\r\nv\r\no\r\nr\r\nc\r\ne yesterday",
    "she mentioned d         i v o r c e yesterday",
    "she mentioned d                              i                              v                              o                              r                              c                              e yesterday",
  ])("private vocab matches however the letters are spaced: %j", text => {
    expect(findLeaks(text, vocab)).toHaveLength(1);
    expect(findLeaks(text, vocab)[0]).toMatch(/^private_vocab:/);
  });

  test.each([
    "she is going through a d  i  v  o  r  c  e",
    "she is going through a d\ti\tv\to\tr\tc\te",
    "she is going through a d\ni\nv\no\nr\nc\ne",
    "she is going through a d         i v o r c e",
  ])("private fact matches however the letters are spaced: %j", text => {
    expect(findLeaks(text, fact).length).toBeGreaterThan(0);
  });

  test.each([
    "J R R Tolkien wrote books",
    "J          R          R Tolkien wrote books",
    "grades a          b          c          d          e          f this term",
    "grades a b c d e f this term",
    "meet at pier 9 on friday",
  ])("benign spaced letters stay clean: %s", text => {
    expect(findLeaks(text, vocab)).toEqual([]);
    expect(findLeaks(text, fact)).toEqual([]);
  });

  test("long non-matching spaced repetition stays clean", () => {
    expect(findLeaks(`${"a ".repeat(500)}!`, vocab)).toEqual([]);
    expect(findLeaks(`d${" ".repeat(5000)}i v o r c e`, vocab)).toHaveLength(1);
  });
});
