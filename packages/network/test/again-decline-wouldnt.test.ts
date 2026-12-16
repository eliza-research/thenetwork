import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart } from "../src/classify.ts";

describe("againDeclineForCounterpart wouldn't/won't", () => {
  test("wouldn't and won't forms decline like don't", () => {
    expect(againDeclineForCounterpart("i don't want to meet them again", [])).toBe(true);
    expect(againDeclineForCounterpart("i wouldn't meet them again", [])).toBe(true);
    expect(againDeclineForCounterpart("i won't see her again", [])).toBe(true);
    expect(againDeclineForCounterpart("i would not meet them again", [])).toBe(true);
  });
  test("can't wait still does not decline", () => {
    expect(againDeclineForCounterpart("can't wait to meet them again", [])).toBe(false);
  });
});
