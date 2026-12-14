import { describe, expect, test } from "vitest";
import { explicitRepeatRequest } from "../src/replies.ts";

describe("explicitRepeatRequest with a trailing courtesy", () => {
  test("a request to meet them again soon or please still names the counterpart", () => {
    expect(explicitRepeatRequest("I want to meet them again please", { requireCounterpart: true })).toBe(true);
    expect(explicitRepeatRequest("I'd love to meet them again soon", { requireCounterpart: true })).toBe(true);
    expect(explicitRepeatRequest("let's meet them again next week", { requireCounterpart: true })).toBe(true);
  });

  test("plain and negative forms keep their readings", () => {
    expect(explicitRepeatRequest("I want to meet them again", { requireCounterpart: true })).toBe(true);
    expect(explicitRepeatRequest("I don't want to meet them again please", { requireCounterpart: true })).toBe(false);
    expect(explicitRepeatRequest("I want to meet again please", { requireCounterpart: true })).toBe(false);
  });
});
