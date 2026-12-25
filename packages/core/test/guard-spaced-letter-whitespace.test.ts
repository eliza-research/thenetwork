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

  test.each([
    "panel: D. Alvarez, I. Brooks, V. Chen, O. Diaz, R. Ellis, C. Ford, E. Grant attended",
    "panel: D Alvarez, I Brooks, V Chen, O Diaz, R Ellis, C Ford, E Grant attended",
    "panel: D.          Alvarez, I.          Brooks, V.          Chen, O.          Diaz attended",
    "choose d, i, v, o, r, c, or e",
    "choose d / i / v / o / r / c / e",
    "options a          b          c          d          e          f          g",
    "grades:\na          b          c\nd          e          f",
    "J.          R.          R. Tolkien wrote books",
  ])("spaced initials lists stay clean: %j", text => {
    expect(findLeaks(text, vocab)).toEqual([]);
    expect(findLeaks(text, fact)).toEqual([]);
  });

  test("bare initials spelling the vocab word still flag (indistinguishable from obfuscation)", () => {
    expect(findLeaks("initials: D          I          V          O          R          C          E", vocab)).toHaveLength(1);
    expect(findLeaks("D.          I.          V.          O.          R.          C.          E. Smith attended", vocab)).toHaveLength(1);
  });

  test("long non-matching spaced repetition stays clean", () => {
    expect(findLeaks(`${"a ".repeat(500)}!`, vocab)).toEqual([]);
    expect(findLeaks(`d${" ".repeat(5000)}i v o r c e`, vocab)).toHaveLength(1);
  });
});
